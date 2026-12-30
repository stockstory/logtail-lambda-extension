import fetchMock from 'jest-fetch-mock';
import type { Request, RequestInit } from 'node-fetch';
import { either as E } from 'fp-ts';
import { logtailLogForwarder, parseMessageWithPowertoolsLogFormat } from '~/forwarders/logtail';
import { FunctionLogEvent } from '~/aws/events';

describe('test logtail log forwarding', () => {
  beforeEach(() => {
    fetchMock.resetMocks();
  });

  const ingestionUrl = 'https://in.logtail.com/';
  const token = 'd4ed7843';

  const log: FunctionLogEvent = {
    type: 'function',
    time: new Date('2022-10-12T00:03:50.000Z'),
    record: '[INFO] Hello world, I am a function!',
  };

  test('forwarder should empty logs queue on successful POST', async () => {
    fetchMock.mockIf((request: Request) => request.url === ingestionUrl, JSON.stringify({ message: 'ok' }), {
      status: 200,
    });

    const listener: { logsQueue: FunctionLogEvent[] } = {
      logsQueue: [log, log, log],
    };

    await logtailLogForwarder(token, ingestionUrl, listener)();

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(fetchMock.mock.calls[0]?.[0]).toEqual(ingestionUrl);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    expect(fetchMock.mock.calls[0]?.[1]?.body).toEqual(
      JSON.stringify([
        { dt: new Date('2022-10-12T00:03:50.000Z'), message: '[INFO] Hello world, I am a function!' },
        { dt: new Date('2022-10-12T00:03:50.000Z'), message: '[INFO] Hello world, I am a function!' },
        { dt: new Date('2022-10-12T00:03:50.000Z'), message: '[INFO] Hello world, I am a function!' },
      ]),
    );
    expect(listener.logsQueue.length).toBe(0);
  });

  test('forwarder rejects and preserves records when delivery exhausts its deadline', async () => {
    fetchMock.mockResponse('bad', { status: 500 });
    const listener = { logsQueue: [log, log, log] };

    await expect(logtailLogForwarder(token, ingestionUrl, listener)(Date.now() + 100)).rejects.toThrow(
      'undelivered records',
    );
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(listener.logsQueue).toEqual([log, log, log]);
  });

  test('forwarder retries failed records before newer records', async () => {
    const later = { ...log, record: 'later' };
    const listener = { logsQueue: [log] };
    fetchMock.mockResponseOnce(() => {
      listener.logsQueue.push(later);
      return Promise.resolve({ status: 500, body: 'bad' });
    });
    fetchMock.mockResponseOnce('ok', { status: 200 });

    await logtailLogForwarder(token, ingestionUrl, listener)();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.body)) as unknown).toEqual([
      { dt: log.time.toISOString(), message: log.record },
      { dt: later.time.toISOString(), message: later.record },
    ]);
    expect(listener.logsQueue).toEqual([]);
  });

  test.each([401, 403, 413])('does not retry permanent HTTP %s and retains its records', async (status) => {
    fetchMock.mockResponse('rejected', { status });
    const listener = { logsQueue: [log] };

    await expect(logtailLogForwarder(token, ingestionUrl, listener)()).rejects.toMatchObject({
      message: `Logtail returned HTTP ${status}`,
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener.logsQueue).toEqual([log]);
  });

  test.each([408, 429])('retries transient HTTP %s', async (status) => {
    fetchMock.mockResponseOnce('retry later', { status });
    fetchMock.mockResponseOnce('ok');
    const listener = { logsQueue: [log] };

    await logtailLogForwarder(token, ingestionUrl, listener)();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(listener.logsQueue).toEqual([]);
  });

  test('preserves network diagnostics while redacting the endpoint and bearer token', async () => {
    const endpoint = 'https://user:password@logs.example.test/?secret=query';
    fetchMock.mockReject(new Error(`request to ${endpoint} failed: ENOTFOUND; bearer ${token}`));
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const listener = { logsQueue: [log] };
    try {
      await expect(logtailLogForwarder(token, endpoint, listener)(Date.now() + 100)).rejects.toThrow('ENOTFOUND');
      const messages = warning.mock.calls.map(([message]) => String(message)).join(' ');
      expect(messages).toContain('ENOTFOUND');
      expect(messages).not.toContain('password');
      expect(messages).not.toContain('secret=query');
      expect(messages).not.toContain(token);
    } finally {
      warning.mockRestore();
    }
  });

  test('forwarder drains records received while a successful send is in flight', async () => {
    const later = { ...log, record: 'terminal summary' };
    const listener = { logsQueue: [log] };
    fetchMock.mockResponseOnce(() => {
      listener.logsQueue.push(later);
      return Promise.resolve({ status: 200, body: 'ok' });
    });
    fetchMock.mockResponseOnce('ok', { status: 200 });

    await logtailLogForwarder(token, ingestionUrl, listener)();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.body)) as unknown).toEqual([
      { dt: later.time.toISOString(), message: later.record },
    ]);
    expect(listener.logsQueue).toEqual([]);
  });

  test('aborts a stalled request at the lifecycle deadline and retains its records', async () => {
    let abortedRequests = 0;
    fetchMock.mockResponse(
      (request: Request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => {
            abortedRequests++;
            reject(new Error('request aborted'));
          });
        }),
    );
    const listener = { logsQueue: [log] };

    await expect(logtailLogForwarder(token, ingestionUrl, listener)(Date.now() + 100)).rejects.toThrow(
      'undelivered records',
    );
    expect(abortedRequests).toBe(1);
    expect(listener.logsQueue).toEqual([log]);
  });
});

describe('test parseMessageWithPowertoolsLogFormat`', () => {
  test('should succeed and return parsed result', () => {
    const log = JSON.stringify({
      level: 'INFO',
      message: 'An event occurred',
      service: 'mylambda-dev-doathing',
      timestamp: '2023-01-18T01:28:02.072Z',
      someProperty: 'hello',
      anotherProperty: ['test'],
    });

    const result = parseMessageWithPowertoolsLogFormat(log);

    expect(result).toStrictEqual({
      _tag: 'Right',
      right: {
        level: 'INFO',
        message: 'An event occurred',
        service: 'mylambda-dev-doathing',
        timestamp: '2023-01-18T01:28:02.072Z',
        someProperty: 'hello',
        anotherProperty: ['test'],
      },
    });
  });

  test('should fail when message is not valid', () => {
    const log = JSON.stringify({
      message: 'An event occurred',
      date: '2023-01-18T01:28:02.072Z',
    });
    const result = parseMessageWithPowertoolsLogFormat(log);

    expect(E.isLeft(result)).toStrictEqual(true);
  });
});
