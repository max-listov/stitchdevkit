import { z } from 'zod';
import { isSha256Hex } from '../../../src/wire-primitives.ts';

/** Exact observation coordinates declared by the product owner, never inferred from a subject. */
export const RuntimeCheckReferenceSchema = z
  .strictObject({
    service: z.string().min(1).max(128),
    nodeId: z.string().min(1).max(128),
    checkId: z.string().min(1).max(128),
    key: z.string().max(192),
    keyKind: z.enum(['plain', 'sha256']),
  })
  .superRefine((value, context) => {
    if (value.keyKind === 'sha256' && !isSha256Hex(value.key))
      context.addIssue({
        code: 'custom',
        path: ['key'],
        message: 'hashed check keys must be exact lowercase SHA256',
      });
  });
export const RuntimeCheckReferencesSchema = z.array(RuntimeCheckReferenceSchema).max(128);
