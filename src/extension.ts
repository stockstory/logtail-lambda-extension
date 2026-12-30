import { function as F, taskEither as TE } from 'fp-ts';
import { InvokeEvent } from '~/aws/events';
import { EnvironmentVars } from '~/env';
import { pollForNextEvent, registerExtension } from '~/aws/api';
import { startTelemetryHttpListener } from '~/httpListener';
import { subscribeTelemetry, SubscriptionBody } from '~/aws/subscribe';
import { logtailLogForwarder } from '~/forwarders/logtail';
import { AbortHandler } from '~/abortHandler';

const SHUTDOWN_BUDGET_MS = 2_000;
const DEADLINE_MARGIN_MS = 50;

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

// noinspection HttpUrlsUsage
export const createExtension = (
  abortHandler: AbortHandler,
  env: EnvironmentVars,
): TE.TaskEither<Error, TE.TaskEither<Error, void>> =>
  F.pipe(
    {
      ...env,
      extensionBaseUrl: `http://${env.AWS_LAMBDA_RUNTIME_API}/${env.AWS_LAMBDA_RUNTIME_EXTENSION_API_VERSION}`,
      telemetryBaseUrl: `http://${env.AWS_LAMBDA_RUNTIME_API}/${env.AWS_LAMBDA_RUNTIME_TELEMETRY_API_VERSION}`,
    },
    TE.of,
    TE.bind('extensionId', ({ extensionBaseUrl, EXTENSION_NAME }) =>
      registerExtension(extensionBaseUrl, EXTENSION_NAME),
    ),
    TE.bind('listener', ({ EXTENSION_NAME, RECEIVER_ADDRESS, RECEIVER_PORT }) =>
      startTelemetryHttpListener(EXTENSION_NAME, RECEIVER_ADDRESS, RECEIVER_PORT),
    ),
    TE.chainFirst(
      ({
        telemetryBaseUrl,
        extensionId,
        RECEIVER_ADDRESS,
        RECEIVER_PORT,
        AWS_LAMBDA_RUNTIME_TELEMETRY_API_VERSION,
        TIMEOUT_MS,
        MAX_BYTES,
        MAX_ITEMS,
        listener,
      }) => {
        const address = listener.server.address();
        const port = address && typeof address !== 'string' ? address.port : RECEIVER_PORT;
        return F.pipe(
          <SubscriptionBody>{
            schemaVersion: AWS_LAMBDA_RUNTIME_TELEMETRY_API_VERSION,
            destination: {
              protocol: 'HTTP',
              URI: `http://${RECEIVER_ADDRESS}:${port}`,
            },
            types: ['function', 'platform'],
            buffering: {
              timeoutMs: TIMEOUT_MS,
              maxBytes: MAX_BYTES,
              maxItems: MAX_ITEMS,
            },
          },
          (body) => subscribeTelemetry(telemetryBaseUrl, extensionId, body),
        );
      },
    ),
    TE.bind('forwardLogs', ({ LOGTAIL_TOKEN, LOGTAIL_HTTP_API_URL, listener }) =>
      TE.of(logtailLogForwarder(LOGTAIL_TOKEN, LOGTAIL_HTTP_API_URL, listener)),
    ),
    TE.map(({ EXTENSION_NAME, extensionId, extensionBaseUrl, forwardLogs, listener }) => {
      let stopping: Promise<void> | undefined;
      const shutdown = (deadlineMs: number): Promise<void> => {
        if (!Number.isFinite(deadlineMs)) return Promise.reject(new Error('Invalid shutdown deadline'));
        if (stopping) return stopping;
        stopping = (async () => {
          try {
            // Keep accepting and forwarding final telemetry until AWS's shutdown deadline.
            do {
              await forwardLogs(deadlineMs);
            } while (await listener.waitForTelemetry(deadlineMs));
          } finally {
            const closed = new Promise<void>((resolve) => listener.server.close(() => resolve()));
            listener.server.closeAllConnections();
            await closed;
            try {
              // An already accepted POST may have finished while the server was closing.
              await forwardLogs(deadlineMs);
            } finally {
              abortHandler.abort();
            }
          }
        })();
        return stopping;
      };

      const invoke = async (event: InvokeEvent): Promise<void> => {
        if (!Number.isFinite(event.deadlineMs)) throw new Error('Invalid invocation deadline');
        const deadlineMs = event.deadlineMs - DEADLINE_MARGIN_MS;
        let completed = false;
        try {
          while (!abortHandler.signal.aborted) {
            await forwardLogs(deadlineMs, abortHandler.signal);
            if (listener.completedRequestIds.delete(event.requestId)) {
              completed = true;
              break;
            }
            if (!(await listener.waitForTelemetry(deadlineMs, abortHandler.signal))) break;
          }
        } finally {
          listener.completedRequestIds.clear();
          // This must settle before the caller can poll /next and allow Lambda to freeze us.
          try {
            await forwardLogs(deadlineMs, abortHandler.signal);
          } finally {
            if (abortHandler.signal.aborted) {
              await shutdown(Date.now() + SHUTDOWN_BUDGET_MS - DEADLINE_MARGIN_MS);
            }
          }
        }
        if (!completed && !abortHandler.signal.aborted) {
          throw new Error(`Runtime completion was not received before the invocation deadline`);
        }
      };

      return F.pipe(
        pollForNextEvent(extensionId, extensionBaseUrl, abortHandler.signal),
        TE.chainW((event) =>
          TE.tryCatch(async () => {
            switch (event.eventType) {
              case 'INVOKE':
                await invoke(event);
                return;
              case 'SHUTDOWN':
                console.log(`[${EXTENSION_NAME}] Draining telemetry before shutdown`);
                await shutdown(Number(event.deadlineMs) - DEADLINE_MARGIN_MS);
                return;
              default: {
                const unexpected: never = event;
                throw new Error(`Unexpected extension event: ${String(unexpected)}`);
              }
            }
          }, toError),
        ),
        TE.orElse((error) => {
          const aborted = abortHandler.signal.aborted;
          return F.pipe(
            TE.tryCatch(() => shutdown(Date.now() + SHUTDOWN_BUDGET_MS - DEADLINE_MARGIN_MS), toError),
            TE.chain(() => (aborted ? TE.right(undefined) : TE.left(error))),
          );
        }),
      );
    }),
  );
