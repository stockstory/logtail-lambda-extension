import http from 'http';
import EventEmitter from 'events';
import { FunctionLogEvent, RuntimeDoneEvent, telemetryEventsSchema } from '~/aws/events';
import { taskEither as TE } from 'fp-ts';

export interface TelemetryHttpListener {
  logsQueue: FunctionLogEvent[];
  completedRequestIds: Set<string>;
  server: http.Server;
  waitForTelemetry: (deadlineMs: number, signal?: AbortSignal) => Promise<boolean>;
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

        const waitForTelemetry = (deadlineMs: number, signal?: AbortSignal): Promise<boolean> =>
          new Promise((notify) => {
            if (signal?.aborted || Date.now() >= deadlineMs) {
              notify(false);
              return;
            }
            if (logsQueue.length > 0) {
              notify(true);
              return;
            }
            const finish = (received: boolean) => {
              clearTimeout(timer);
              events.removeListener('telemetry', receivedTelemetry);
              signal?.removeEventListener('abort', aborted);
              notify(received);
            };
            const receivedTelemetry = () => finish(true);
            const aborted = () => finish(false);
            const timer = setTimeout(() => finish(false), Math.max(0, deadlineMs - Date.now()));
            events.once('telemetry', receivedTelemetry);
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
              const parsed = telemetryEventsSchema.safeParse(JSON.parse(body) as unknown);
              if (!parsed.success) {
                response.writeHead(400).end();
                console.error(`[${EXTENSION_NAME}] Invalid telemetry payload`);
                return;
              }
              // Queue the entire delivery before making runtimeDone visible to the event loop.
              logsQueue.push(...parsed.data.filter((event): event is FunctionLogEvent => event.type === 'function'));
              for (const event of parsed.data.filter(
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
          resolve({ logsQueue, completedRequestIds, server, waitForTelemetry }),
        );
      }),
    (error) => new Error(`Failed to start http logging listener: ${error instanceof Error ? error.message : error}`),
  );
