import { z } from 'zod';
import { absolutePath } from '../../../../src/absolute-path.ts';

/** The owner of one PM2 daemon namespace. */
export const Pm2ManagerScopeSchema = z.strictObject({
  managerScope: absolutePath('PM2_HOME must be absolute'),
  osUid: z.number().int().nonnegative(),
});
export type Pm2ManagerScope = z.infer<typeof Pm2ManagerScopeSchema>;

/* Scope comes from the verified reader, never from a process's foreign metadata. */
const scopes = new WeakMap<object, Pm2ManagerScope>();
export function bindPm2ProcessScope<T extends object>(
  process: T,
  scope: Pm2ManagerScope,
): T {
  scopes.set(process, Pm2ManagerScopeSchema.parse(scope));
  return process;
}
export function pm2ProcessScope(process: object): Pm2ManagerScope | undefined {
  return scopes.get(process);
}
export function samePm2ProcessScope(left: object, right: object): boolean {
  const a = scopes.get(left);
  const b = scopes.get(right);
  return a?.managerScope === b?.managerScope && a?.osUid === b?.osUid;
}
export function canControlPm2Process(instance: object): boolean {
  const scope = scopes.get(instance);
  return scope !== undefined && scope.osUid === process.getuid?.();
}
