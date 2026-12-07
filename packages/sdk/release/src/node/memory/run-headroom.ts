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
import { prepareHeadroomStands } from './stand-headroom.ts';
import {
  onlineNonPausableStands,
  type Pm2Control,
  pauseStandsForRun,
  readReleaseMemory,
  type recoverReleaseMemoryPause,
  systemPm2,
} from './stand-pause.ts';
import {
  type SystemdStandControl,
  systemdDriftProbe,
  systemSystemd,
} from './systemd-stand-control.ts';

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
  systemd?: SystemdStandControl;
  recover?: typeof recoverReleaseMemoryPause;
  prepareStands?: typeof prepareHeadroomStands;
  pauseStands?: typeof pauseStandsForRun;
  drift?: typeof releaseMemoryListDrift;
  nonPausable?: typeof onlineNonPausableStands;
  now?: () => number;
}

function describeNonWaitableMemoryRefusal(input: {
  refusal: string;
  nonPausable: readonly string[];
  paused: readonly string[];
  hasPolicy: boolean;
}): string {
  if (input.nonPausable.length > 0) {
    const policyNote = input.hasPolicy
      ? 'not declared pausable in release-memory.json'
      : 'no release-memory.json allows pausing them';
    const pausedNote =
      input.paused.length > 0 ? ` (after pausing ${input.paused.join(', ')})` : '';
    return `${input.refusal} No other run holds a place on this node; non-pausable stand(s) remain online${pausedNote}: ${input.nonPausable.join(', ')} (${policyNote}). Waiting will not free this memory.`;
  }
  const pausedNote =
    input.paused.length > 0
      ? `pausing declared stands (${input.paused.join(', ')}) did not free enough memory`
      : 'no declared pausable stand was online to pause';
  return `${input.refusal} No other run holds a place on this node and ${pausedNote}; waiting will not free this memory.`;
}

/**
 * Judge memory and disk headroom for a heavy run that already holds a node run place.
 *
 * Before measuring memory, adopts orphaned pausable stand holds from exited runs rather than
 * restarting them right before a heavy run, and identifies recently returned stands still
 * inside their startup warmup window so cold RSS cannot fool admission. When memory is short
 * (or warming stands remain online), pauses declared stands incrementally (`pausePm2`, then
 * `pauseSystemd`) and re-measures. Any refusal, disk-only shortage, or error immediately restores
 * adopted and newly paused stands so no stand is left stranded down.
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
  const systemd = input.deps?.systemd ?? systemSystemd;
  const memory = (
    input.deps?.readMemory ?? (() => readReleaseMemory(input.policyDirectory))
  )();

  let adopted: string[] = [];
  let warming: string[] = [];
  let disarmAdoptedRestore = () => {};
  let activeRestore: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void> =
    async () => {};

  if (memory !== null) {
    if (input.deps?.recover !== undefined) {
      await input.deps.recover({
        records: input.recordsDirectory,
        pm2,
        systemd,
        report: input.report,
      });
    } else {
      const prepared = await (input.deps?.prepareStands ?? prepareHeadroomStands)({
        memory,
        records: input.recordsDirectory,
        pm2,
        systemd,
        report: input.report,
        ...(input.runContext ? { runContext: input.runContext } : {}),
        ...(input.deps?.now ? { now: input.deps.now } : {}),
      });
      adopted = prepared.adopted;
      warming = prepared.warming;
      disarmAdoptedRestore = prepared.disarmAdoptedRestore;
      activeRestore = prepared.restoreAdopted;
    }
  }

  try {
    const initialMeasured = await measure();
    const initialRefusal = releaseHeadroomRefusal({
      measured: initialMeasured,
      required,
      subject: 'run',
    });
    const memoryShort = initialMeasured.availableMemoryBytes < required.memoryBytes;
    const diskShort = initialMeasured.freeDiskBytes < required.diskBytes;

    if (diskShort && !memoryShort) {
      await activeRestore();
      return {
        status: 'busy',
        message: initialRefusal ?? 'run-headroom-insufficient: disk space is short',
        waitsFor: 'run-headroom-insufficient',
      };
    }

    if (initialRefusal === null && warming.length === 0) {
      return { status: 'admitted', restore: activeRestore };
    }

    if (memory === null) {
      const refusalMessage =
        initialRefusal ?? 'run-headroom-insufficient: memory is short';
      if (input.otherRunsActive) {
        return {
          status: 'busy',
          message: refusalMessage,
          waitsFor: 'run-headroom-insufficient',
        };
      }
      const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
        null,
        pm2,
        systemd,
      );
      if (nonPausable.length > 0) {
        return {
          status: 'refused',
          message: describeNonWaitableMemoryRefusal({
            refusal: refusalMessage,
            nonPausable,
            paused: [],
            hasPolicy: false,
          }),
        };
      }
      return {
        status: 'busy',
        message: refusalMessage,
        waitsFor: 'run-headroom-insufficient',
      };
    }

    if (memoryShort && initialRefusal !== null) {
      input.report(`→ release memory: ${initialRefusal}`);
    } else if (warming.length > 0) {
      input.report(
        `→ release memory: pausing recently returned stand(s) still warming up (${warming.join(', ')}) before measuring headroom`,
      );
    }

    let lastMeasured: Awaited<ReturnType<typeof measureReleaseHeadroom>> | undefined;
    const session = await (input.deps?.pauseStands ?? pauseStandsForRun)({
      memory,
      pm2,
      systemd,
      report: input.report,
      records: input.recordsDirectory,
      ...(adopted.length > 0 ? { previouslyPaused: adopted } : {}),
      ...(warming.length > 0 ? { mustPause: warming } : {}),
      ...(input.runContext ? { runContext: input.runContext } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      onTakeOver: disarmAdoptedRestore,
      stopWhen: async () => {
        lastMeasured = await measure();
        return lastMeasured.availableMemoryBytes >= required.memoryBytes;
      },
    });
    if (session.newlyPaused.length > 0) {
      activeRestore = session.restore;
    }
    const drift = await (input.deps?.drift ?? releaseMemoryListDrift)(
      memory,
      pm2,
      systemdDriftProbe(systemd),
    );
    if (drift !== null) input.report(`→ release memory: ${drift.said}`);

    if (session.paused.length > 0) {
      const afterMeasured = lastMeasured ?? (await measure());
      const afterRefusal = releaseHeadroomRefusal({
        measured: afterMeasured,
        required,
        subject: 'run',
      });
      if (afterRefusal === null) {
        return { status: 'admitted', restore: activeRestore };
      }
      await activeRestore();
      if (
        afterMeasured.availableMemoryBytes >= required.memoryBytes ||
        input.otherRunsActive
      ) {
        return {
          status: 'busy',
          message: afterRefusal,
          waitsFor: 'run-headroom-insufficient',
        };
      }
      const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
        memory,
        pm2,
        systemd,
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
    }

    const refusalMessage = initialRefusal ?? 'run-headroom-insufficient: memory is short';
    if (input.otherRunsActive) {
      return {
        status: 'busy',
        message: refusalMessage,
        waitsFor: 'run-headroom-insufficient',
      };
    }
    const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
      memory,
      pm2,
      systemd,
    );
    return {
      status: 'refused',
      message: describeNonWaitableMemoryRefusal({
        refusal: refusalMessage,
        nonPausable,
        paused: [],
        hasPolicy: true,
      }),
    };
  } catch (error) {
    // tolerates: stand restore failure while rethrowing the primary headroom measurement error.
    await activeRestore({
      interrupted: true,
      detail: describePauseInterruption(error),
    }).catch(() => {});
    throw error;
  }
}
