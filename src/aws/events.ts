import { z } from 'zod';

export interface InvokeEvent {
  eventType: 'INVOKE';
  deadlineMs: number;
  requestId: string;
  invokedFunctionArn: string;
  tracing: {
    type: string;
    value: string;
  };
}

export interface ShutdownEvent {
  eventType: 'SHUTDOWN';
  shutdownReason: string;
  deadlineMs: string;
}

export type FunctionLogEvent = z.infer<typeof functionLogEventSchema>;

export const functionLogEventSchema = z.object({
  type: z.literal('function'),
  time: z.preprocess((value) => (typeof value === 'string' ? new Date(value) : undefined), z.date()), // "2022-10-12T00:03:50.000Z"
  record: z.string(), // "[INFO] Hello world, I am a function!"
});

export const runtimeDoneEventSchema = z.object({
  type: z.literal('platform.runtimeDone'),
  time: z.preprocess((value) => (typeof value === 'string' ? new Date(value) : undefined), z.date()),
  record: z.object({ requestId: z.string().min(1) }),
});

export type RuntimeDoneEvent = z.infer<typeof runtimeDoneEventSchema>;

// Other platform records are needed in the subscription, but are not application logs.
const otherPlatformEventSchema = z.object({
  type: z.string().refine((type) => type.startsWith('platform.') && type !== 'platform.runtimeDone'),
  time: z.preprocess((value) => (typeof value === 'string' ? new Date(value) : undefined), z.date()),
  record: z.unknown(),
});

export const telemetryEventsSchema = z.array(
  z.union([functionLogEventSchema, runtimeDoneEventSchema, otherPlatformEventSchema]),
);
