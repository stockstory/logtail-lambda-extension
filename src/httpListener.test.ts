import fetchMock from 'jest-fetch-mock';
import { taskEither as TE, function as F } from 'fp-ts';
import { startTelemetryHttpListener, TelemetryHttpListener } from '~/httpListener';
import fetch from 'node-fetch';

const EXTENSION_NAME = 'test-extension';
const serverEndpoint = new URL('http://localhost:9324');

const startServer = () =>
  F.pipe(
    startTelemetryHttpListener(EXTENSION_NAME, serverEndpoint.hostname, Number(serverEndpoint.port)),
    TE.mapLeft((error) => {
      throw error;
    }),
    TE.toUnion,
  )();

describe('test http logs listener', () => {
  let listener: TelemetryHttpListener;

  beforeAll(async () => {
    listener = await startServer();
    fetchMock.disableMocks();
    fetchMock.dontMock();
  });

  afterAll((done) => {
    fetchMock.enableMocks();
    fetchMock.mockReset();
    listener.server.close(done);
  });

  afterEach(() => {
    listener.logsQueue.splice(0);
    listener.completedRequestIds.clear();
  });

  test('http server should receive logs', async () => {
    const response = await fetch('http://localhost:9324', {
      method: 'POST',
      body: JSON.stringify([
        {
          type: 'function',
          time: '2022-10-12T00:03:50.000Z',
          record: '[INFO] Hello world, I am a function!',
        },
      ]),
    });

    expect(response.status).toBe(200);
    expect(listener.logsQueue.length).toBe(1);
  });

  test('http server should return status 400 on malformed logs', async () => {
    const response = await fetch('http://localhost:9324', {
      method: 'POST',
      body: JSON.stringify([
        {
          type: 'function',
          time: '2022-664333',
          record: 1,
        },
      ]),
    });

    expect(response.status).toBe(400);
    expect(listener.logsQueue.length).toBe(0);
  });

  test('accepts mixed platform telemetry and queues all function logs before completion', async () => {
    const response = await fetch('http://localhost:9324', {
      method: 'POST',
      body: JSON.stringify([
        { type: 'platform.start', time: '2026-12-29T16:00:00Z', record: { requestId: 'test' } },
        { type: 'platform.runtimeDone', time: '2026-12-29T16:16:06Z', record: { requestId: 'test' } },
        { type: 'function', time: '2026-12-29T16:16:06Z', record: 'final summary' },
      ]),
    });
    expect(response.status).toBe(200);
    expect(listener.logsQueue.map((x) => x.record)).toEqual(['final summary']);
    expect(listener.completedRequestIds.delete('test')).toBe(true);
  });

  test('does not discard valid logs or runtimeDone because of an invalid sibling', async () => {
    const response = await fetch('http://localhost:9324', {
      method: 'POST',
      body: JSON.stringify([
        { type: 'function', time: '2026-12-29T16:16:06Z', record: 42 },
        { type: 'platform.runtimeDone', time: '2026-12-29T16:16:06Z', record: { requestId: 'mixed' } },
        { type: 'function', time: '2026-12-29T16:16:06Z', record: 'valid summary' },
      ]),
    });

    expect(response.status).toBe(200);
    expect(listener.logsQueue.map((entry) => entry.record)).toEqual(['valid summary']);
    expect(listener.completedRequestIds.has('mixed')).toBe(true);
  });

  test('normalizes JSON LogFormat function records for forwarding', async () => {
    const record = { level: 'INFO', message: 'structured summary', details: { completed: 420 } };
    const response = await fetch('http://localhost:9324', {
      method: 'POST',
      body: JSON.stringify([{ type: 'function', time: '2026-12-29T16:16:06Z', record }]),
    });

    expect(response.status).toBe(200);
    expect(listener.logsQueue.map((entry) => entry.record)).toEqual([JSON.stringify(record)]);
  });

  test('returns 400 for invalid JSON without terminating the receiver', async () => {
    expect((await fetch('http://localhost:9324', { method: 'POST', body: '{invalid' })).status).toBe(400);
    expect((await fetch('http://localhost:9324', { method: 'GET' })).status).toBe(200);
  });

  test('reports queued records even when their notification preceded the wait', async () => {
    await fetch('http://localhost:9324', {
      method: 'POST',
      body: JSON.stringify([{ type: 'function', time: '2026-12-29T16:16:06Z', record: 'late record' }]),
    });

    expect(await listener.waitForTelemetry(Date.now() + 100)).toBe(true);
    expect(listener.logsQueue.map((entry) => entry.record)).toEqual(['late record']);
  });
});
