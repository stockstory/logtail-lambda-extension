import fetch from 'node-fetch';
import { setTimeout as delay } from 'timers/promises';
import { Readable } from 'stream';
import { FunctionLogEvent } from '~/aws/events';
import { function as F, either as E } from 'fp-ts';
import { z } from 'zod';

// @see https://awslabs.github.io/aws-lambda-powertools-typescript/latest/core/logger/#standard-structured-keys
export const powertoolsLogSchema = z
  .object({
    level: z.string(), // Logging level set for the Lambda function's invocation
    message: z.string(), // A descriptive, human-readable representation of this log item
    timestamp: z.string(), // Timestamp string in simplified extended ISO format (ISO 8601)
    service: z.string(), // A unique name identifier of the service this Lambda function belongs to, by default service_undefined
    xray_trace_id: z.string().optional(), // X-Ray Trace ID. Always present in Lambda environment, but not sent locally.
    sampling_rate: z.number().optional(), // When enabled, it prints all the logs of a percentage of invocations, e.g. 10%
    error: z.string().optional(), // Optional - An object containing information about the Error passed to the logger
  })
  .passthrough();

export type PowertoolsLogRecord = z.infer<typeof powertoolsLogSchema>;

export const parseMessageWithPowertoolsLogFormat = (message: string): E.Either<Error, PowertoolsLogRecord> =>
  F.pipe(
    E.tryCatch(
      (): unknown => JSON.parse(message),
      (reason) => new Error(`String is not JSON: ${reason}`),
    ),
    E.chain((entry) => {
      const result = powertoolsLogSchema.safeParse(entry);

      if (result.success) {
        return E.right(result.data);
      } else {
        return E.left(new Error(`Message is not in lambda powertools format`));
      }
    }),
  );

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_RETRY_DELAY_MS = 1_000;

export class LogForwardingError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = 'LogForwardingError';
  }
}

export const logtailLogForwarder =
  (token: string, ingestionUrl: string, listener: { logsQueue: FunctionLogEvent[] }) =>
  async (deadlineMs = Date.now() + REQUEST_TIMEOUT_MS, signal?: AbortSignal): Promise<void> => {
    if (!Number.isFinite(deadlineMs)) throw new Error('Invalid log forwarding deadline');
    let retryDelayMs = 50;
    let lastFailure: LogForwardingError | undefined;
    const stopped = () =>
      new LogForwardingError(
        `Log forwarding stopped with ${listener.logsQueue.length} undelivered records${
          lastFailure ? `: ${lastFailure.message}` : ''
        }`,
        true,
      );
    while (listener.logsQueue.length > 0) {
      if (signal?.aborted || Date.now() >= deadlineMs) throw stopped();
      const logs = listener.logsQueue.splice(0);
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, Math.min(REQUEST_TIMEOUT_MS, Math.max(0, deadlineMs - Date.now())));
      try {
        const response = await fetch(ingestionUrl, {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify(
            logs.map((log) =>
              F.pipe(
                log.record,
                parseMessageWithPowertoolsLogFormat,
                E.fold(
                  () => ({ dt: log.time, message: log.record }),
                  ({ message, ...data }) => ({ dt: log.time, message, data }),
                ),
              ),
            ),
          ),
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        });
        if (!response.ok) {
          // Error response bodies may contain logged payloads; retain only the HTTP status.
          if (response.body instanceof Readable) response.body.destroy();
          throw new LogForwardingError(
            `Logtail returned HTTP ${response.status}`,
            response.status === 408 || response.status === 429 || response.status >= 500,
          );
        }
        await response.text();
        retryDelayMs = 50;
      } catch (error) {
        listener.logsQueue.unshift(...logs);
        const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        // node-fetch includes the target URL in network errors. Do not expose credentials or query strings.
        const withoutUrls = reason.replace(/https?:\/\/[^\s]+/g, '[ingestion endpoint]');
        const detail = (token ? withoutUrls.split(token).join('[redacted]') : withoutUrls).slice(0, 500);
        lastFailure = error instanceof LogForwardingError ? error : new LogForwardingError(detail, true);
        if (!lastFailure.retryable) throw lastFailure;
        if (signal?.aborted || Date.now() >= deadlineMs) throw stopped();
        console.warn(
          `Log forwarding failed (${lastFailure.message}); retrying ${listener.logsQueue.length} queued records`,
        );
        try {
          await delay(Math.min(retryDelayMs, deadlineMs - Date.now()), undefined, { signal });
        } catch {
          throw stopped();
        }
        retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
    }
  };
