import type {
  AppsControlAnswer,
  AppsControlCall,
  AppsControlTarget,
} from '../apps-control/contract.ts';
import {
  type AppsUnitControllerOptions,
  createDefaultAppsUnitController,
} from './console-unit-controller.ts';

/**
 * The typed control call (`app-control` of the runtime owner), served by the console's own
 * controller: the same stand and quick-run methods, the same refusals, one journal record per
 * request under surface `typed-call` with the verified caller. The person or agent the caller acts
 * for is the record's actor; a call that names none is recorded as `unknown`, never as the owner
 * process that served it.
 */
export function controlAppsByCall(
  platform: NodeJS.Platform = process.platform,
  options?: AppsUnitControllerOptions,
): (call: AppsControlCall & { readonly caller: string }) => Promise<AppsControlAnswer> {
  return async (call) => {
    if (
      call.persist &&
      (call.action !== 'stop' ||
        (call.kind !== 'dev-stand' &&
          call.kind !== 'ad-hoc' &&
          call.kind !== 'quick-run'))
    ) {
      return {
        status: 'failed',
        detail:
          'dev-stand-args-invalid: persist keeps stopped processes or dev-stand roles down; it goes with stop only',
      };
    }
    const target: AppsControlTarget = {
      kind: call.kind,
      id: call.units.join(' ').slice(0, 256),
      roles: [],
      units: [...call.units],
    };
    const control = createDefaultAppsUnitController(platform, {
      ...options,
      surface: 'typed-call',
      caller: call.caller,
      actor: call.operator ?? { kind: 'unknown' },
      ...(call.persist ? { persist: true } : {}),
    });
    return control({ action: call.action, units: call.units, target });
  };
}
