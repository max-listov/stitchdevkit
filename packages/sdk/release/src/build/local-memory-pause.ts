import os from 'node:os';
import path from 'node:path';
import type { ReleaseMemoryPauseRunContext } from '../node/memory/pause-records.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
} from '../node/memory/pause-restore.ts';
import { prepareHeadroomStands } from '../node/memory/stand-headroom.ts';
import {
  type Pm2Control,
  pauseStandsForRun,
  RELEASE_MEMORY_PAUSES,
  readReleaseMemory,
  type recoverReleaseMemoryPause,
  systemPm2,
} from '../node/memory/stand-pause.ts';
import {
  type SystemdStandControl,
  systemdDriftProbe,
  systemSystemd,
} from '../node/memory/systemd-stand-control.ts';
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
  systemd?: SystemdStandControl;
  recover?: typeof recoverReleaseMemoryPause;
  prepareStands?: typeof prepareHeadroomStands;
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
  const systemd = input.deps?.systemd ?? systemSystemd;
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
      let warming: string[] = [];
      let adoptedOnEntry = false;
      let disarmAdoptedRestore = () => {};
      if (!recovered) {
        recovered = true;
        if (input.deps?.recover !== undefined) {
          await input.deps.recover({
            records: recordsDirectory,
            pm2,
            systemd,
            report,
          });
        } else {
          const prepared = await (input.deps?.prepareStands ?? prepareHeadroomStands)({
            memory,
            records: recordsDirectory,
            pm2,
            systemd,
            report,
            ...(input.runContext ? { runContext: input.runContext } : {}),
          });
          warming = prepared.warming;
          disarmAdoptedRestore = prepared.disarmAdoptedRestore;
          if (prepared.adopted.length > 0) {
            adoptedOnEntry = true;
            pausedStands = [...new Set([...pausedStands, ...prepared.adopted])];
            restoreCurrent = prepared.restoreAdopted;
          }
        }
      }
      report(
        `→ release memory: local gate needs ${gibibytes(requiredBytes)}, ${gibibytes(measured.availableMemoryBytes)} available`,
      );
      let lastMeasured: LocalMemoryMeasurement | undefined;
      const hadPriorPause = pausedStands.length > 0;
      let activeRestore = restoreCurrent;
      try {
        const session = await (input.deps?.pauseStands ?? pauseStandsForRun)({
          memory,
          pm2,
          systemd,
          report,
          records: recordsDirectory,
          ...(hadPriorPause ? { previouslyPaused: pausedStands } : {}),
          ...(warming.length > 0 ? { mustPause: warming } : {}),
          ...(input.runContext ? { runContext: input.runContext } : {}),
          ...(signal ? { signal } : {}),
          onTakeOver: disarmAdoptedRestore,
          stopWhen: async () => {
            lastMeasured = await measure();
            return lastMeasured.availableMemoryBytes >= requiredBytes;
          },
        });
        const drift = await (input.deps?.drift ?? releaseMemoryListDrift)(
          memory,
          pm2,
          systemdDriftProbe(systemd),
        );
        if (drift !== null) report(`→ release memory: ${drift.said}`);
        if (session.newlyPaused.length === 0 && !adoptedOnEntry) return false;
        if (session.newlyPaused.length > 0) activeRestore = session.restore;
        const after = lastMeasured ?? (await measure());
        if (after.availableMemoryBytes >= requiredBytes) {
          pausedStands = session.paused;
          restoreCurrent = activeRestore;
          return true;
        }
        if (!hadPriorPause || adoptedOnEntry) {
          await activeRestore();
          pausedStands = [];
          restoreCurrent = async () => {};
          return false;
        }
        pausedStands = session.paused;
        restoreCurrent = activeRestore;
        return false;
      } catch (error) {
        // tolerates: stand restore failure while rethrowing the primary headroom measurement error.
        await activeRestore({
          interrupted: true,
          detail: describePauseInterruption(error),
        }).catch(() => {});
        if (!hadPriorPause || adoptedOnEntry) {
          pausedStands = [];
          restoreCurrent = async () => {};
        }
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
