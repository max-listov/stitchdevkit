import { z } from 'zod';

/** The transports an operator names; `dispatched` is no word of theirs (`schemas.ts`). */
export const OperatorDeployModeSchema = z.enum(['actions', 'direct', 'local']);
export type OperatorDeployMode = z.infer<typeof OperatorDeployModeSchema>;
