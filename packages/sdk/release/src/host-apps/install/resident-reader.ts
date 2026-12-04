import path from 'node:path';
import { processAlive } from '../../../../src/os-errno.ts';
import {
  loadAdjustedTimeoutMs,
  type NodeLoadSnapshot,
} from '../../node/update/load-budget.ts';
import { readDarwinParentPid } from '../../node/update/process-table.ts';
import { NodeUpdateRefusal } from '../../node/update/refusal.ts';
import { proveCatalogReader } from '../../read-only/catalog-reader-compatibility.ts';
import type {
  HostAppsInstallInput,
  HostAppsPaths,
  ResidentReadActivation,
} from './contract.ts';
import { writeInstalledJson } from './installed-files.ts';

/**
 * How long an activated reader may take to answer on its socket while its process lives.
 *
 * The reader answers once it has built its handlers and bound every socket it serves. Measured
 * on one node from the stop of the previous reader to the first answer of the next: 2.0 s on a
 * quiet machine, 5.6 s and 6.3 s while the machine ran other work. The wait used to be 5 s, so
 * the 6.3 s start was rolled back 110 ms after the reader began serving, and the same release
 * installed two minutes later. The window is the one the candidate proof already gives a slow
 * node for its first snapshot (`readCandidateSnapshot`).
 */
export const RESIDENT_READER_WINDOW_MS = 30_000;

/**
 * Waits for the reader the service manager started to answer as that process.
 *
 * What tells a slow start from a broken candidate is the process, not the clock: a reader that
 * is still starting has the process the manager named, and one that failed has none. So the
 * wait ends at once when that process is gone (`resident-reader-exited`), which is also what a
 * manager restarting a crashed reader looks like, since the restart has another pid. A process
 * that lives and never answers is refused when the window closes (`resident-reader-not-ready`).
 * Both carry what the last proof said as their cause.
 */
export async function waitForResidentReader(input: {
  socketPath: string;
  pid: number;
  /** True when `pid` is a thin bundle launcher and the resident runs as its immediate child. */
  wrapped?: boolean;
  readParentPid?: (pid: number) => Promise<number | null>;
  prove?: (
    socketPath: string,
    pid?: number,
  ) => Promise<{ candidateSha256: string | null; pid: number } | undefined>;
  alive?: (pid: number) => boolean;
  windowMs?: number;
  pauseMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sampleLoad?: () => NodeLoadSnapshot;
}): Promise<void> {
  const prove = input.prove ?? proveCatalogReader;
  const alive = input.alive ?? processAlive;
  const readParent = input.readParentPid ?? readDarwinParentPid;
  const pauseMs = input.pauseMs ?? 50;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline =
    now() +
    (input.windowMs ??
      loadAdjustedTimeoutMs(RESIDENT_READER_WINDOW_MS, {
        ...(input.sampleLoad ? { sample: input.sampleLoad() } : {}),
        maxMs: RESIDENT_READER_WINDOW_MS * 4,
      }));
  for (;;) {
    try {
      if (input.wrapped === true) {
        const capability = await prove(input.socketPath, undefined);
        const childPid = capability?.pid;
        if (
          childPid === undefined ||
          (childPid !== input.pid && (await readParent(childPid)) !== input.pid)
        ) {
          throw new Error(
            `catalog-reader-incompatible: expected child of launcher pid ${input.pid}, observed pid ${childPid ?? 'unknown'}`,
          );
        }
      } else {
        await prove(input.socketPath, input.pid);
      }
      return;
    } catch (cause) {
      if (!alive(input.pid))
        throw new NodeUpdateRefusal('resident-reader-exited', { cause });
      if (now() >= deadline)
        throw new NodeUpdateRefusal('resident-reader-not-ready', { cause });
    }
    await sleep(pauseMs);
  }
}

/**
 * Proves the activated reader answers on its socket and records which socket that is.
 *
 * Only an install that activated a reader with a live process has anything to prove: a
 * projection (a host-shaped root, no manager) has no pid. This runs after the switch and never
 * before, so a failed proof leaves the transaction to roll back.
 */
export async function verifyResidentReader(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  activatesReader: boolean;
  activation: ResidentReadActivation;
}): Promise<ResidentReadActivation> {
  const { activation, paths } = input;
  if (!input.activatesReader || activation.pid === null) return activation;
  if (input.installer.verifyResident)
    await input.installer.verifyResident(paths.residentReadSocket, activation.pid);
  else
    await waitForResidentReader({
      socketPath: paths.residentReadSocket,
      pid: activation.pid,
      ...(activation.bundleExecutable ? { wrapped: true } : {}),
      ...(input.installer.readParentPid
        ? { readParentPid: input.installer.readParentPid }
        : {}),
    });
  await writeInstalledJson(path.join(paths.stateRoot, 'catalog.json.reader.json'), {
    socketPath: paths.residentReadSocket,
  });
  return { ...activation, status: 'active' };
}
