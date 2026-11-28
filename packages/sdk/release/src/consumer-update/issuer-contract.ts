import { z } from 'zod';
import { NodeUpdateAbsolutePathSchema } from '../node/update/contract.ts';

/** Machine-owned issuer configuration. A consumer request chooses none of these values. */
export const ConsumerUpdateIssuerProfileSchema = z.strictObject({
  schema: z.literal('consumer-update-issuer-profile/v1'),
  originRoot: NodeUpdateAbsolutePathSchema,
  privateKeyPath: NodeUpdateAbsolutePathSchema,
  publicKeyPath: NodeUpdateAbsolutePathSchema,
  wireSocketPath: NodeUpdateAbsolutePathSchema,
  wireNodeConfig: NodeUpdateAbsolutePathSchema,
  stateRoot: NodeUpdateAbsolutePathSchema,
  callers: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/))
    .min(1)
    .max(16)
    .refine((items) => new Set(items).size === items.length),
});

export type ConsumerUpdateIssuerProfile = z.infer<
  typeof ConsumerUpdateIssuerProfileSchema
>;
