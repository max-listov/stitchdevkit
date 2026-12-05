import os from 'node:os';
import path from 'node:path';
import type { ReleaseMemoryPauseRunContext } from '../node/memory/pause-records.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
} from '../node/memory/pause-restore.ts';
import {
  type Pm2Control,
  pauseStandsForRun,
  RELEASE_MEMORY_PAUSES,
  readReleaseMemory,
  recoverReleaseMemoryPause,
  systemPm2,
} from '../node/memory/stand-pause.ts';
import {
  type ReleaseMemory,
  releaseMemoryListDrift,
} from '../node/policy/release-memory-contract.ts';
import { readNodeRunPolicy } from '../node/run-policy.ts';
import { gibibytes } from '../terminal/gibibytes.ts';
import {
  type LocalMemoryMeasurement,
  measureLocalBuildMemory,
} from './local-build-memory.ts';

export interface LocalReleaseMemoryReclaimerDeps {
  policyDirectory?: string;
  recordsDirectory?: string;
  readNodePolicy?: typeof readNodeRunPolicy;
  readMemory?: (policyDirectory: string) => ReleaseMemory | null;
  pm2?: Pm2Control;
  recover?: typeof recoverReleaseMemoryPause;
  pauseStands?: typeof pauseStandsForRun;
  drift?: typeof releaseMemoryListDrift;
  measure?: () => Promise<LocalMemoryMeasurement>;
}

export interface LocalReleaseMemoryReclaimer {
  reclaim(input: {
    requiredBytes: number;
    measured: LocalMemoryMeasurement;
    signal?: AbortSignal;
  }): Promise<boolean>;
  restore(options?: ReleaseMemoryPauseRestoreOptions): Promise<void>;
}

/**
 * Pause development stands declared in `release-memory.json` when a local deploy gate
 * running outside a node run place would otherwise be refused for insufficient memory.
 *
 * Restores every stand it paused when `restore()` runs (on completion, refusal or failure),
 * mirroring `admitRunPlaceHeadroom`. When no `release-memory.json` exists or no declared
 * stand is online, returns `false` so local build admission refuses honestly.
 */
export function createLocalReleaseMemoryReclaimer(input: {
  report?: (line: string) => void;
  runContext?: ReleaseMemoryPauseRunContext;
  deps?: LocalReleaseMemoryReclaimerDeps;
}): LocalReleaseMemoryReclaimer {
  const report = input.report ?? ((line: string) => console.log(line));
  const measure = input.deps?.measure ?? measureLocalBuildMemory;
  const pm2 = input.deps?.pm2 ?? systemPm2;
  let recovered = false;
  let pausedStands: string[] = [];
  let restoreCurrent: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void> =
    async () => {};

  async function resolveDirectories(): Promise<{
    policyDirectory: string;
    recordsDirectory: string;
  }> {
    if (
      input.deps?.policyDirectory !== undefined &&
      input.deps?.recordsDirectory !== undefined
    ) {
      return {
        policyDirectory: input.deps.policyDirectory,
        recordsDirectory: input.deps.recordsDirectory,
      };
    }
    const policy = await (input.deps?.readNodePolicy ?? readNodeRunPolicy)();
    const stateRoot = policy ? (policy.policy.admissionRoot ?? policy.stateRoot) : null;
    return {
      policyDirectory:
        input.deps?.policyDirectory ?? policy?.policyDirectory ?? os.tmpdir(),
      recordsDirectory:
        input.deps?.recordsDirectory ??
        path.join(stateRoot ?? os.tmpdir(), RELEASE_MEMORY_PAUSES),
    };
  }

  return {
    async reclaim({ requiredBytes, measured, signal }) {
      const { policyDirectory, recordsDirectory } = await resolveDirectories();
      const memory = (input.deps?.readMemory ?? readReleaseMemory)(policyDirectory);
      if (memory === null) return false;
      if (!recovered) {
        recovered = true;
        await (input.deps?.recover ?? recoverReleaseMemoryPause)({
          records: recordsDirectory,
          pm2,
          report,
        });
      }
      report(
        `→ release memory: local gate needs ${gibibytes(requiredBytes)}, ${gibibytes(measured.availableMemoryBytes)} available`,
      );
      let lastMeasured: LocalMemoryMeasurement | undefined;
      const hadPriorPause = pausedStands.length > 0;
      const session = await (input.deps?.pauseStands ?? pauseStandsForRun)({
        memory,
        pm2,
        report,
        records: recordsDirectory,
        ...(hadPriorPause ? { previouslyPaused: pausedStands } : {}),
        ...(input.runContext ? { runContext: input.runContext } : {}),
        ...(signal ? { signal } : {}),
        stopWhen: async () => {
          lastMeasured = await measure();
          return lastMeasured.availableMemoryBytes >= requiredBytes;
        },
      });
      const drift = await (input.deps?.drift ?? releaseMemoryListDrift)(memory, pm2);
      if (drift !== null) report(`→ release memory: ${drift.said}`);
      if (session.newlyPaused.length === 0) return false;
      try {
        const after = lastMeasured ?? (await measure());
        if (after.availableMemoryBytes >= requiredBytes) {
          pausedStands = session.paused;
          restoreCurrent = session.restore;
          return true;
        }
        if (!hadPriorPause) {
          await session.restore();
          return false;
        }
        pausedStands = session.paused;
        restoreCurrent = session.restore;
        return false;
      } catch (error) {
        // tolerates: stand restore failure while rethrowing the primary measurement error.
        await session
          .restore({
            interrupted: true,
            detail: describePauseInterruption(error),
          })
          .catch(() => {});
        throw error;
      }
    },
    async restore(options) {
      const restore = restoreCurrent;
      restoreCurrent = async () => {};
      pausedStands = [];
      await restore(options);
    },
  };
}
