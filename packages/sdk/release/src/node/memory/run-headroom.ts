import {
  type measureReleaseHeadroom,
  releaseHeadroomRefusal,
  releaseHeadroomRequirement,
} from '../../release/headroom.ts';
import type { RunBudget } from '../../run/envelope.ts';
import {
  type ReleaseMemory,
  releaseMemoryListDrift,
} from '../policy/release-memory-contract.ts';
import type { ReleaseMemoryPauseRunContext } from './pause-records.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
} from './pause-restore.ts';
import {
  onlineNonPausableStands,
  type Pm2Control,
  pauseStandsForRun,
  readReleaseMemory,
  recoverReleaseMemoryPause,
  systemPm2,
} from './stand-pause.ts';

export type RunPlaceHeadroomOutcome =
  | {
      status: 'admitted';
      restore: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void>;
    }
  | { status: 'busy'; message: string; waitsFor: 'run-headroom-insufficient' }
  | { status: 'refused'; message: string };

export interface RunPlaceHeadroomDeps {
  measure?: () => Promise<Awaited<ReturnType<typeof measureReleaseHeadroom>>>;
  readMemory?: () => ReleaseMemory | null;
  pm2?: Pm2Control;
  recover?: typeof recoverReleaseMemoryPause;
  pauseStands?: typeof pauseStandsForRun;
  drift?: typeof releaseMemoryListDrift;
  nonPausable?: typeof onlineNonPausableStands;
}

function describeNonWaitableMemoryRefusal(input: {
  refusal: string;
  nonPausable: readonly string[];
  paused: readonly string[];
  hasPolicy: boolean;
}): string {
  if (input.nonPausable.length > 0) {
    const policyNote = input.hasPolicy
      ? 'not in pausePm2'
      : 'no release-memory.json allows pausing them';
    const pausedNote =
      input.paused.length > 0 ? ` (after pausing ${input.paused.join(', ')})` : '';
    return `${input.refusal} No other run holds a place on this node; non-pausable PM2 stand(s) remain online${pausedNote}: ${input.nonPausable.join(', ')} (${policyNote}). Waiting will not free this memory.`;
  }
  const pausedNote =
    input.paused.length > 0
      ? `pausing declared stands (${input.paused.join(', ')}) did not free enough memory`
      : 'no declared pausePm2 stand was online to pause';
  return `${input.refusal} No other run holds a place on this node and ${pausedNote}; waiting will not free this memory.`;
}

/**
 * Judge memory and disk headroom for a heavy run that already holds a node run place.
 *
 * When memory is short because of development stands rather than another run, pauses the stands
 * declared in `release-memory.json` (recording the pause for monitors and crash recovery) and
 * re-measures once. If headroom still does not fit, restores paused stands immediately: waits only
 * when another run holds memory, and refuses at once when non-pausable stands or static memory
 * hold it so the run never stalls for two hours.
 */
export async function admitRunPlaceHeadroom(input: {
  budget: Pick<RunBudget, 'memoryMb' | 'scratchMb'>;
  policyDirectory: string;
  recordsDirectory: string;
  otherRunsActive: boolean;
  report: (line: string) => void;
  measure: () => Promise<Awaited<ReturnType<typeof measureReleaseHeadroom>>>;
  runContext?: ReleaseMemoryPauseRunContext;
  signal?: AbortSignal;
  deps?: RunPlaceHeadroomDeps;
}): Promise<RunPlaceHeadroomOutcome> {
  const required = releaseHeadroomRequirement(input.budget);
  const measure = input.deps?.measure ?? input.measure;
  const pm2 = input.deps?.pm2 ?? systemPm2;
  const memory = (
    input.deps?.readMemory ?? (() => readReleaseMemory(input.policyDirectory))
  )();

  if (memory !== null) {
    await (input.deps?.recover ?? recoverReleaseMemoryPause)({
      records: input.recordsDirectory,
      pm2,
      report: input.report,
    });
  }

  const initialMeasured = await measure();
  const initialRefusal = releaseHeadroomRefusal({
    measured: initialMeasured,
    required,
    subject: 'run',
  });
  if (initialRefusal === null) return { status: 'admitted', restore: async () => {} };

  const memoryShort = initialMeasured.availableMemoryBytes < required.memoryBytes;
  if (!memoryShort) {
    return {
      status: 'busy',
      message: initialRefusal,
      waitsFor: 'run-headroom-insufficient',
    };
  }

  if (memory === null) {
    if (input.otherRunsActive) {
      return {
        status: 'busy',
        message: initialRefusal,
        waitsFor: 'run-headroom-insufficient',
      };
    }
    const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
      null,
      pm2,
    );
    if (nonPausable.length > 0) {
      return {
        status: 'refused',
        message: describeNonWaitableMemoryRefusal({
          refusal: initialRefusal,
          nonPausable,
          paused: [],
          hasPolicy: false,
        }),
      };
    }
    return {
      status: 'busy',
      message: initialRefusal,
      waitsFor: 'run-headroom-insufficient',
    };
  }

  input.report(`→ release memory: ${initialRefusal}`);
  let lastMeasured: Awaited<ReturnType<typeof measureReleaseHeadroom>> | undefined;
  const session = await (input.deps?.pauseStands ?? pauseStandsForRun)({
    memory,
    pm2,
    report: input.report,
    records: input.recordsDirectory,
    ...(input.runContext ? { runContext: input.runContext } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    stopWhen: async () => {
      lastMeasured = await measure();
      return lastMeasured.availableMemoryBytes >= required.memoryBytes;
    },
  });
  const drift = await (input.deps?.drift ?? releaseMemoryListDrift)(memory, pm2);
  if (drift !== null) input.report(`→ release memory: ${drift.said}`);

  if (session.paused.length > 0) {
    try {
      const afterMeasured = lastMeasured ?? (await measure());
      const afterRefusal = releaseHeadroomRefusal({
        measured: afterMeasured,
        required,
        subject: 'run',
      });
      if (afterRefusal === null) {
        return { status: 'admitted', restore: session.restore };
      }
      await session.restore();
      if (input.otherRunsActive) {
        return {
          status: 'busy',
          message: afterRefusal,
          waitsFor: 'run-headroom-insufficient',
        };
      }
      const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
        memory,
        pm2,
      );
      return {
        status: 'refused',
        message: describeNonWaitableMemoryRefusal({
          refusal: afterRefusal,
          nonPausable,
          paused: session.paused,
          hasPolicy: true,
        }),
      };
    } catch (error) {
      // tolerates: stand restore failure while rethrowing the primary headroom measurement error.
      await session
        .restore({
          interrupted: true,
          detail: describePauseInterruption(error),
        })
        .catch(() => {});
      throw error;
    }
  }

  if (input.otherRunsActive) {
    return {
      status: 'busy',
      message: initialRefusal,
      waitsFor: 'run-headroom-insufficient',
    };
  }
  const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
    memory,
    pm2,
  );
  return {
    status: 'refused',
    message: describeNonWaitableMemoryRefusal({
      refusal: initialRefusal,
      nonPausable,
      paused: [],
      hasPolicy: true,
    }),
  };
}
