import { z } from 'zod';

/**
 * The authorization scopes enforced by the runtime owner contract, declaration and service.
 *
 * `dev-stand-pin` stays separate from `runtime-control` for the same reason `runtime-job`
 * does: placing or clearing a temporary parking hold on a dev stand must never grant
 * `start`, `restart-execute`, `transition-execute`, `cancel`, or `external-close`.
 *
 * `app-control` starts, stops, restarts and removes the node's dev stands and quick runs by
 * DevKit's own methods (`app-control`), each target a unit `node-snapshot-read` names; it opens no
 * runtime operation and no pin.
 */
export const RuntimeOwnerScopeSchema = z.enum([
  'runtime-read',
  'runtime-open',
  'runtime-control',
  'runtime-force',
  'runtime-job',
  'dev-stand-pin',
  'app-control',
  'runtime-edit',
]);

export type RuntimeOwnerScope = z.infer<typeof RuntimeOwnerScopeSchema>;
