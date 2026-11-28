import type { HostAppsProfile } from '../../host-apps/profile.ts';
import type { RuntimeOwnerAccess } from '../../runtime/owner/owner-service.ts';

/**
 * Who may ask the runtime owner what: the callers the node profile declares.
 *
 * The scopes come from the service's own type rather than being written out again
 * here. They were written out, and the third copy is what a new scope met: adding one
 * to the enum and the contract left this signature narrower than the thing it is
 * passed to, so the failure landed on an unrelated line about an argument that «is not
 * assignable». One name for one list.
 *
 * A grant is one entry: its scopes over its targets, and nothing across entries. A caller that
 * may pin dev stands and control one runtime is declared twice, each entry naming its own
 * targets, so the right to hold a stand never becomes the right to restart what shares its id.
 */
export function runtimeOwnerAccessFor(
  profile: HostAppsProfile | null,
): RuntimeOwnerAccess {
  const service = profile?.runtimeOwnerService;
  if (!service) {
    return Object.assign(
      async () => {
        throw new Error('runtime-owner-service-undeclared');
      },
      { grantedTargets: () => [] },
    );
  }
  return Object.assign(
    async (request: Parameters<RuntimeOwnerAccess>[0]) => {
      const granted = service.callers.some(
        (entry) =>
          entry.caller === request.caller &&
          entry.scopes.includes(request.scope) &&
          (request.target === null || entry.targets.includes(request.target)),
      );
      if (!granted) throw new Error('runtime-owner-access-denied');
    },
    {
      grantedTargets: ({
        caller,
        scope,
      }: Parameters<RuntimeOwnerAccess['grantedTargets']>[0]) => {
        const targets = new Set<string>();
        for (const entry of service.callers) {
          if (entry.caller !== caller || !entry.scopes.includes(scope)) continue;
          for (const target of entry.targets) targets.add(target);
        }
        return [...targets].sort();
      },
    },
  );
}
