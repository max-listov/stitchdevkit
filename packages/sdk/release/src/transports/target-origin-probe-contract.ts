import { z } from 'zod';

export const TargetOriginProbeSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('available') }),
  z.strictObject({ status: z.literal('refused'), reason: z.string().min(1).max(1000) }),
]);
