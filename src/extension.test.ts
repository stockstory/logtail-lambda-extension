import http from 'http';
import EventEmitter from 'events';
import fetchMock from 'jest-fetch-mock';
import type { Request } from 'node-fetch';
import { either as E, function as F, taskEither as TE } from 'fp-ts';
import { createExtension } from '~/extension';
import { createAbortHandler, AbortHandler } from '~/abortHandler';
import { parseEnvironmentVariables } from '~/env';
import { InvokeEvent, ShutdownEvent } from '~/aws/events';
import * as receiver from '~/httpListener';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};
const log = (message: string) => ({ type: 'function', time: '2026-12-29T16:16:06.461Z', record: message });
const runtimeDone = (requestId: string) => ({
  type: 'platform.runtimeDone',
  time: '2026-12-29T16:16:06.469Z',
  record: { requestId, status: 'error' },
});

describe('extension telemetry lifecycle', () => {
  let listener: receiver.TelemetryHttpListener;
  let runner: TE.TaskEither<Error, void>;
  let abortHandler: AbortHandler;
  let event: InvokeEvent | ShutdownEvent;
  let polled: ReturnType<typeof deferred<void>>;
  let sendStarted: ReturnType<typeof deferred<void>>;
  let sendFailed: ReturnType<typeof deferred<void>>;
  let blockedSend: Promise<void> | undefined;
  let failures: number;
  let accepted: string[];
  let subscribedTypes: string[];

  const request = (method: string, payload?: unknown): Promise<number> => {
    const address = listener.server.address();
    if (!address || typeof address === 'string') throw new Error('Receiver is not listening');
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: address.port, method }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(payload === undefined ? undefined : JSON.stringify(payload));
    });
  };

  beforeEach(async () => {
    fetchMock.resetMocks();
    polled = deferred<void>();
    sendStarted = deferred<void>();
    sendFailed = deferred<void>();
    blockedSend = undefined;
    failures = 0;
    accepted = [];
    subscribedTypes = [];
    abortHandler = createAbortHandler(new EventEmitter());
    event = {
      eventType: 'INVOKE',
      requestId: 'current',
      deadlineMs: Date.now() + 5_000,
      invokedFunctionArn: 'arn:aws:lambda:us-west-2:123456789012:function:test',
      tracing: { type: 'X-Amzn-Trace-Id', value: 'test' },
    };
    const start = receiver.startTelemetryHttpListener;
    jest.spyOn(receiver, 'startTelemetryHttpListener').mockImplementation((...args) =>
      F.pipe(
        start(...args),
        TE.map((value) => {
          listener = value;
          return value;
        }),
      ),
    );
    fetchMock.mockResponse(async (req: Request) => {
      if (req.url.endsWith('/extension/register')) {
        return { body: '{}', headers: { 'lambda-extension-identifier': 'test-extension' } };
      }
      if (req.url.endsWith('/telemetry')) {
        const body = JSON.parse(await req.text()) as { types: string[] };
        subscribedTypes = body.types;
        return 'OK';
      }
      if (req.url.endsWith('/extension/event/next')) {
        polled.resolve();
        return JSON.stringify(event);
      }
      if (req.url === 'https://logs.example.test/') {
        const body = await req.text();
        sendStarted.resolve();
        if (failures-- > 0) {
          sendFailed.resolve();
          return { body: 'unavailable', status: 503 };
        }
        if (blockedSend) await blockedSend;
        accepted.push(body);
        return 'OK';
      }
      throw new Error(`Unexpected request ${req.url}`);
    });
    const env = parseEnvironmentVariables({
      AWS_LAMBDA_RUNTIME_API: 'runtime.example.test',
      RECEIVER_ADDRESS: '127.0.0.1',
      RECEIVER_PORT: '0',
      LOGTAIL_TOKEN: 'test-token',
      LOGTAIL_HTTP_API_URL: 'https://logs.example.test/',
    });
    if (E.isLeft(env)) throw env.left;
    const result = await createExtension(abortHandler, env.right)();
    if (E.isLeft(result)) throw result.left;
    runner = result.right;
  });

  afterEach(async () => {
    abortHandler.abort();
    if (listener.server.listening) {
      const closed = new Promise<void>((resolve) => listener.server.close(() => resolve()));
      listener.server.closeAllConnections();
      await closed;
    }
    jest.restoreAllMocks();
  });

  const messages = () => accepted.flatMap((body) => (JSON.parse(body) as { message: string }[]).map((x) => x.message));

  test('awaits runtime completion and drains terminal records received during an in-flight send', async () => {
    const release = deferred<void>();
    blockedSend = release.promise;
    let completed = false;
    const running = runner().then((result) => {
      completed = true;
      return result;
    });
    await polled.promise;
    expect(await request('POST', [log('earlier batch')])).toBe(200);
    await sendStarted.promise;
    expect(completed).toBe(false);

    // runtimeDone may precede the final log within the same HTTP delivery.
    expect(await request('POST', [runtimeDone('current'), log('last batch'), log('run summary')])).toBe(200);
    expect(completed).toBe(false);
    release.resolve();

    expect(E.isRight(await running)).toBe(true);
    expect(subscribedTypes).toContain('platform');
    expect(messages()).toEqual(['earlier batch', 'last batch', 'run summary']);
    expect(listener.logsQueue).toEqual([]);
  });

  test('ignores runtime completion for a different invocation', async () => {
    let completed = false;
    const running = runner().then((result) => {
      completed = true;
      return result;
    });
    await polled.promise;
    expect(await request('POST', [runtimeDone('previous')])).toBe(200);
    expect(await request('GET')).toBe(200);
    expect(completed).toBe(false);
    expect(await request('POST', [runtimeDone('current')])).toBe(200);
    expect(E.isRight(await running)).toBe(true);
    expect(listener.completedRequestIds.size).toBe(0);
  });

  test('keeps the receiver open for late shutdown logs and retries a failed send before closing', async () => {
    failures = 1;
    expect(await request('POST', [log('queued before shutdown')])).toBe(200);
    event = { eventType: 'SHUTDOWN', shutdownReason: 'SPINDOWN', deadlineMs: String(Date.now() + 500) };
    const stopping = runner();
    await sendFailed.promise;
    expect(await request('POST', [log('late shutdown log')])).toBe(200);

    expect(E.isRight(await stopping)).toBe(true);
    expect(messages()).toEqual(['queued before shutdown', 'late shutdown log']);
    expect(listener.server.listening).toBe(false);
    expect(abortHandler.signal.aborted).toBe(true);
  });

  test('drains queued logs on cancellation before stopping the receiver', async () => {
    const release = deferred<void>();
    blockedSend = release.promise;
    const running = runner();
    await polled.promise;
    expect(await request('POST', [log('last log before cancellation')])).toBe(200);
    await sendStarted.promise;
    abortHandler.abort();
    blockedSend = undefined;
    release.resolve();

    expect(E.isRight(await running)).toBe(true);
    expect(messages()).toContain('last log before cancellation');
    expect(listener.logsQueue).toEqual([]);
    expect(listener.server.listening).toBe(false);
  });

  test('reports shutdown delivery failure instead of claiming a successful flush', async () => {
    failures = Number.MAX_SAFE_INTEGER;
    expect(await request('POST', [log('undelivered')])).toBe(200);
    event = { eventType: 'SHUTDOWN', shutdownReason: 'FAILURE', deadlineMs: String(Date.now() + 150) };

    const result = await runner();

    expect(E.isLeft(result)).toBe(true);
    expect(listener.logsQueue.map((entry) => entry.record)).toEqual(['undelivered']);
    expect(listener.server.listening).toBe(false);
  });
});
