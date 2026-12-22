import * as z from 'zod';

/** Messages from relay to agent. Time budgets are durations, never clock times, so a wrong PC clock is harmless. */
export const ToAgent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('challenge'), nonce: z.string().max(200) }),
  z.object({ type: z.literal('probe'), id: z.string().max(100) }),
  z.object({
    type: z.literal('call'), id: z.string().max(100), tool: z.string().max(60),
    args: z.record(z.string(), z.unknown()), client: z.string().max(100),
    access: z.enum(['read', 'write']), budgetMs: z.number().positive().max(600_000),
  }),
]);
export type ToAgent = z.infer<typeof ToAgent>;

export const ToRelay = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'), deviceId: z.string().max(100), signature: z.string().max(200),
    projects: z.array(z.object({ name: z.string().max(200), mode: z.enum(['edit', 'read-only']) })).max(100),
  }),
  z.object({ type: z.literal('probe-ok'), id: z.string().max(100), ok: z.boolean() }),
  z.object({ type: z.literal('result'), id: z.string().max(100), text: z.string(), isError: z.boolean() }),
]);
export type ToRelay = z.infer<typeof ToRelay>;

export const CLOSE = { replaced: 4001, badAuth: 4003, revoked: 4004, stale: 4008 } as const;

/** Binding the relay address stops one relay from replaying another relay's challenge. */
export const authMessage = (relay: string, deviceId: string, nonce: string) =>
  Buffer.from(`codebridge-device-v1\n${relay}\n${deviceId}\n${nonce}`);
