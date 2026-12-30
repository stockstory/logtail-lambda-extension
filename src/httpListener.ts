import http from 'http';
import EventEmitter from 'events';
import { FunctionLogEvent, RuntimeDoneEvent, telemetryEventSchema } from '~/aws/events';
import { taskEither as TE } from 'fp-ts';
import { z } from 'zod';

const telemetryBatchSchema = z.array(z.unknown());

export interface TelemetryHttpListener {
  logsQueue: FunctionLogEvent[];
  completedRequestIds: Set<string>;
  server: http.Server;
  waitForTelemetry: (deadlineMs: number, signal?: AbortSignal) => Promise<boolean>;
  waitForRuntimeDone: (requestId: string, deadlineMs: number, signal?: AbortSignal) => Promise<boolean>;
}

// AWS delivers function logs and runtime completion through this same receiver.
export const startTelemetryHttpListener = (
  EXTENSION_NAME: string,
  address: string,
  port: number,
): TE.TaskEither<Error, TelemetryHttpListener> =>
  TE.tryCatch(
    () =>
      new Promise((resolve, reject) => {
        const logsQueue: FunctionLogEvent[] = [];
        const completedRequestIds = new Set<string>();
        const events = new EventEmitter();

        const waitFor = (ready: () => boolean, deadlineMs: number, signal?: AbortSignal): Promise<boolean> =>
          new Promise((notify) => {
            if (signal?.aborted || Date.now() >= deadlineMs) {
              notify(false);
              return;
            }
            if (ready()) {
              notify(true);
              return;
            }
            const finish = (received: boolean) => {
              clearTimeout(timer);
              events.removeListener('telemetry', receivedTelemetry);
              signal?.removeEventListener('abort', aborted);
              notify(received);
            };
            const receivedTelemetry = () => {
              if (ready()) finish(true);
            };
            const aborted = () => finish(false);
            const timer = setTimeout(() => finish(false), Math.max(0, deadlineMs - Date.now()));
            events.on('telemetry', receivedTelemetry);
            signal?.addEventListener('abort', aborted, { once: true });
          });

        const server = http.createServer((request, response) => {
          if (request.method === 'GET') {
            response.writeHead(200).end();
            return;
          }
          if (request.method !== 'POST') {
            response.writeHead(405).end();
            return;
          }
          let body = '';
          request.setEncoding('utf8');
          request.on('data', (data: string) => (body += data));
          request.on('error', () => response.destroy());
          request.on('end', () => {
            try {
              const parsed = telemetryBatchSchema.safeParse(JSON.parse(body) as unknown);
              if (!parsed.success) {
                response.writeHead(400).end();
                console.error(`[${EXTENSION_NAME}] Invalid telemetry payload`);
                return;
              }
              // Decode entries independently: an invalid log must not hide runtimeDone or valid siblings.
              const validEvents = parsed.data.flatMap((entry) => {
                const result = telemetryEventSchema.safeParse(entry);
                return result.success ? [result.data] : [];
              });
              const invalidCount = parsed.data.length - validEvents.length;
              if (invalidCount > 0) {
                console.warn(`[${EXTENSION_NAME}] Rejected ${invalidCount} invalid telemetry records`);
                if (validEvents.length === 0) {
                  response.writeHead(400).end();
                  return;
                }
              }
              // Queue the entire delivery before making runtimeDone visible to the event loop.
              logsQueue.push(...validEvents.filter((event): event is FunctionLogEvent => event.type === 'function'));
              for (const event of validEvents.filter(
                (event): event is RuntimeDoneEvent => event.type === 'platform.runtimeDone',
              )) {
                completedRequestIds.add(event.record.requestId);
              }
              events.emit('telemetry');
              response.writeHead(200).end();
            } catch {
              response.writeHead(400).end();
              console.error(`[${EXTENSION_NAME}] Invalid telemetry JSON`);
            }
          });
        });

        server.on('error', reject);
        server.listen(port, address, undefined, () =>
          resolve({
            logsQueue,
            completedRequestIds,
            server,
            waitForTelemetry: (deadlineMs, signal) => waitFor(() => logsQueue.length > 0, deadlineMs, signal),
            waitForRuntimeDone: (requestId, deadlineMs, signal) =>
              waitFor(() => completedRequestIds.has(requestId), deadlineMs, signal),
          }),
        );
      }),
    (error) => new Error(`Failed to start http logging listener: ${error instanceof Error ? error.message : error}`),
  );
