import { sleepAbortable } from '../../../../src/abortable-sleep.ts';
import {
  type measureReleaseHeadroom,
  releaseHeadroomRefusal,
  releaseHeadroomRequirement,
} from '../../release/headroom.ts';
import type { RunBudget } from '../../run/envelope-contract.ts';
import {
  type ReleaseMemory,
  releaseMemoryListDrift,
} from '../policy/release-memory-contract.ts';
import { onlineNonPausableStands } from './non-pausable-stands.ts';
import type { ReleaseMemoryPauseRunContext } from './pause-records.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
} from './pause-restore.ts';
import { prepareHeadroomStands } from './stand-headroom.ts';
import {
  pauseStandsForRun,
  readReleaseMemory,
  type recoverReleaseMemoryPause,
} from './stand-pause.ts';
import { StandStateUnreadableError } from './stand-state-unreadable.ts';
import {
  type SystemdStandControl,
  systemdDriftProbe,
  systemSystemd,
} from './systemd-stand-control.ts';

type RunPlaceHeadroomOutcome =
  | {
      status: 'admitted';
      restore: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void>;
    }
  | {
      status: 'busy';
      message: string;
      waitsFor: 'run-headroom-insufficient' | 'stand-state-unreadable';
    }
  | { status: 'refused'; message: string };

export interface RunPlaceHeadroomDeps {
  measure?: () => Promise<Awaited<ReturnType<typeof measureReleaseHeadroom>>>;
  readMemory?: () => ReleaseMemory | null;
  systemd?: SystemdStandControl;
  recover?: typeof recoverReleaseMemoryPause;
  prepareStands?: typeof prepareHeadroomStands;
  pauseStands?: typeof pauseStandsForRun;
  drift?: typeof releaseMemoryListDrift;
  nonPausable?: typeof onlineNonPausableStands;
  now?: () => number;
  /** How long a shortage no other run explains is looked at again, and how often. */
  shortage?: { readonly outlastMs: number; readonly everyMs: number };
}

/**
 * A program outside the queue, a compiler for one, takes gigabytes for some seconds. A shortage counts as one
 * that waiting does not end when it lasted this long, with the stands already paused.
 */
const SHORTAGE = { outlastMs: 30_000, everyMs: 1_000 } as const;

/** The first measurement with enough memory, or the last one of the time a passing shortage is given. */
async function outlastShortage(input: {
  required: ReturnType<typeof releaseHeadroomRequirement>;
  measure: () => Promise<Awaited<ReturnType<typeof measureReleaseHeadroom>>>;
  report: (line: string) => void;
  signal: AbortSignal | undefined;
  times: { readonly outlastMs: number; readonly everyMs: number };
}): Promise<Awaited<ReturnType<typeof measureReleaseHeadroom>>> {
  const { required, measure, times } = input;
  const until = performance.now() + times.outlastMs;
  input.report(
    `→ release memory: still short; a program outside the queue may give it back, so it is measured for ${Math.ceil(times.outlastMs / 1_000)} s more`,
  );
  for (;;) {
    await sleepAbortable(times.everyMs, input.signal);
    const measured = await measure();
    if (
      measured.availableMemoryBytes >= required.memoryBytes ||
      performance.now() >= until
    )
      return measured;
  }
}

/**
 * A run that needs the stands' state and cannot read it waits in line, named. Unknown is neither
 * "no stand to pause" nor "waiting will not free this memory", so it is not a refusal; and a
 * supervisor that answers on the next ask lets the run pause its stands then. `shortage` is the
 * measured refusal when there is one: an unread supervisor never claims a shortage nobody measured.
 */
function unreadableStandsWait(
  error: StandStateUnreadableError,
  shortage: string | null,
): RunPlaceHeadroomOutcome {
  return {
    status: 'busy',
    message: shortage === null ? error.message : `${shortage}; ${error.message}`,
    waitsFor: 'stand-state-unreadable',
  };
}

function describeNonWaitableMemoryRefusal(input: {
  refusal: string;
  nonPausable: readonly string[];
  paused: readonly string[];
  hasPolicy: boolean;
}): string {
  if (input.nonPausable.length > 0) {
    const policyNote = input.hasPolicy
      ? 'not in pause-stands'
      : 'pause-stands names none of them';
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
 * inside their startup warmup window so cold RSS cannot fool admission. When the stands cannot be
 * read for that, memory is measured anyway: a run it suffices for is admitted without pausing
 * anything, and a run it does not suffice for asks the stands again to pause them, and waits as
 * `stand-state-unreadable` when they still cannot be read. When memory is short
 * (or warming stands remain online), pauses declared systemd stands incrementally (`pauseSystemd`)
 * and re-measures. A shortage that no other run explains is measured for a while longer (`SHORTAGE`) before
 * it is a refusal. Any refusal, disk-only shortage, or error immediately restores adopted and newly
 * paused stands so no stand is left stranded down.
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
  const systemd = input.deps?.systemd ?? systemSystemd;
  const memory = (
    input.deps?.readMemory ?? (() => readReleaseMemory(input.policyDirectory))
  )();

  const outlast = () =>
    outlastShortage({
      required,
      measure,
      report: input.report,
      signal: input.signal,
      times: input.deps?.shortage ?? SHORTAGE,
    });
  const refusalOf = (measured: Awaited<ReturnType<typeof measureReleaseHeadroom>>) =>
    releaseHeadroomRefusal({ measured, required, subject: 'run' });
  /** With no stand to pause: `null` when the shortage lasted, and the run is refused. */
  const passedShortage = async (): Promise<RunPlaceHeadroomOutcome | null> => {
    const measured = await outlast();
    const refusal = refusalOf(measured);
    if (refusal === null) return { status: 'admitted', restore: activeRestore };
    return measured.availableMemoryBytes < required.memoryBytes
      ? null
      : { status: 'busy', message: refusal, waitsFor: 'run-headroom-insufficient' };
  };

  let adopted: string[] = [];
  let warming: string[] = [];
  let disarmAdoptedRestore = () => {};
  let activeRestore: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void> =
    async () => {};

  if (memory !== null) {
    if (input.deps?.recover !== undefined) {
      await input.deps.recover({
        records: input.recordsDirectory,
        systemd,
        report: input.report,
      });
    } else {
      let prepared: Awaited<ReturnType<typeof prepareHeadroomStands>> | null = null;
      try {
        prepared = await (input.deps?.prepareStands ?? prepareHeadroomStands)({
          memory,
          records: input.recordsDirectory,
          systemd,
          report: input.report,
          ...(input.runContext ? { runContext: input.runContext } : {}),
          ...(input.deps?.now ? { now: input.deps.now } : {}),
        });
      } catch (error) {
        // tolerates: stands that cannot be read before measuring; memory decides, and pausing reads them again.
        if (!(error instanceof StandStateUnreadableError)) throw error;
      }
      if (prepared !== null) {
        adopted = prepared.adopted;
        warming = prepared.warming;
        disarmAdoptedRestore = prepared.disarmAdoptedRestore;
        activeRestore = prepared.restoreAdopted;
      }
    }
  }

  let initialRefusal: string | null = null;
  try {
    const initialMeasured = await measure();
    initialRefusal = releaseHeadroomRefusal({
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
        systemd,
      );
      if (nonPausable.length > 0) {
        const passed = await passedShortage();
        if (passed !== null) return passed;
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
      systemdDriftProbe(systemd),
    );
    if (drift !== null) input.report(`→ release memory: ${drift.said}`);

    if (session.paused.length > 0) {
      let afterMeasured = lastMeasured ?? (await measure());
      if (
        afterMeasured.availableMemoryBytes < required.memoryBytes &&
        !input.otherRunsActive
      )
        afterMeasured = await outlast();
      const afterRefusal = refusalOf(afterMeasured);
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
    const passed = await passedShortage();
    if (passed !== null) return passed;
    const nonPausable = await (input.deps?.nonPausable ?? onlineNonPausableStands)(
      memory,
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
    if (error instanceof StandStateUnreadableError)
      return unreadableStandsWait(error, initialRefusal);
    throw error;
  }
}
