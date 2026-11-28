import { randomUUID } from 'node:crypto';
import {
  type HostAppsRestartResult,
  HostAppsRestartResultSchema,
} from '../contract-events.ts';
import {
  createHostAppsControlInvocation,
  type HostAppsControlInvocation,
  type HostAppsControlOptions,
} from '../control-options.ts';
import {
  type HostAppsRestartObservation,
  HostAppsRestartObservationSchema,
  matchesHostAppsRestartBinding,
  matchesHostAppsRestartObservation,
} from '../restart-observation.ts';
import type { Pm2OperatorContext } from './operator-context.ts';
import { restartObservedPm2Process } from './restart.ts';
import { canControlPm2Process } from './scope.ts';

async function restartUnderInvocation(
  context: Pm2OperatorContext,
  target: string,
  observed: HostAppsRestartObservation | undefined,
  control: HostAppsControlInvocation,
): Promise<HostAppsRestartResult> {
  const expected = observed
    ? HostAppsRestartObservationSchema.parse(observed)
    : undefined;
  control.signal.throwIfAborted();
  const selected = await context.resolve(target, control);
  if (selected.status !== 'ok') {
    return HostAppsRestartResultSchema.parse({
      status: selected.status === 'ambiguous-target' ? 'ambiguous-target' : 'not-found',
    });
  }
  if (!selected.row.instance || !canControlPm2Process(selected.process))
    return { status: 'unsupported-contract' };
  const accepted =
    expected ??
    HostAppsRestartObservationSchema.parse({
      selector: selected.row.selector,
      catalogRevision: 0,
      revisionSha256: selected.revisionSha256,
      releaseSha: selected.row.releaseSha,
      binding: selected.row.binding,
      instance: selected.row.instance,
    });
  if (
    !matchesHostAppsRestartObservation(
      accepted,
      { catalogRevision: 0, revisionSha256: selected.revisionSha256 },
      selected.row,
    )
  ) {
    return { status: 'stale-revision' };
  }
  const fenced = await context.resolve(target, control);
  if (
    fenced.status !== 'ok' ||
    !matchesHostAppsRestartObservation(
      accepted,
      { catalogRevision: 0, revisionSha256: fenced.revisionSha256 },
      fenced.row,
    )
  ) {
    return HostAppsRestartResultSchema.parse({ status: 'stale-revision' });
  }
  const invocationId = randomUUID();
  control.invocationId = invocationId;
  const result = await restartObservedPm2Process({
    command: context.pm2,
    capture: context.capture,
    selected: fenced.process,
    control,
    sleep: context.sleep,
    readCandidate: async () => {
      const current = await context.resolve(target, control);
      return current.status === 'ok' &&
        matchesHostAppsRestartBinding(accepted, current.row)
        ? current.process
        : null;
    },
  });
  return HostAppsRestartResultSchema.parse({ ...result, invocationId });
}

/** Restart one target, refusing if what was observed is no longer what is running. */
export async function restartPm2Target(
  context: Pm2OperatorContext,
  target: string,
  observed?: HostAppsRestartObservation,
  options: HostAppsControlOptions = {},
): Promise<HostAppsRestartResult> {
  const control = createHostAppsControlInvocation(options);
  try {
    return await restartUnderInvocation(context, target, observed, control);
  } catch (error) {
    if (control.signal.aborted) return control.cancelled();
    throw error;
  } finally {
    control.close();
  }
}
