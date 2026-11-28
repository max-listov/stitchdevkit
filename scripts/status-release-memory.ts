import path from 'node:path';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import {
  RELEASE_MEMORY_PAUSES,
  readReleaseMemory,
  recoverReleaseMemoryPause,
} from '../packages/sdk/release/src/node/memory/stand-pause.ts';
import { releaseMemoryListDrift } from '../packages/sdk/release/src/node/policy/release-memory-contract.ts';
import { readNodeRunPolicy } from '../packages/sdk/release/src/node/run-policy.ts';
import { ownerStateRoot } from './status-footprint.ts';
import type { Line } from './status-line.ts';

/** The drift of this machine's own list; a machine that names no stands has none. */
async function machineListDrift() {
  const memory = readReleaseMemory(path.dirname(hostAppsPlatformPaths({}).profileFile));
  return memory === null ? null : await releaseMemoryListDrift(memory);
}

/**
 * A list that names a stand PM2 does not hold is not green: the entry frees nothing, and the
 * person who reads it believes it does. Apps the list does not name are said and judged no worse.
 *
 * Stands a release paused and never returned are started here too, so a status read after an
 * interrupted release brings them back without waiting for the next release. Only the release
 * owner (root) holds the records and the stands.
 */
export async function releaseMemoryLine(
  input: {
    uid?: number;
    stateRoot?: string | null;
    recover?: typeof recoverReleaseMemoryPause;
    /** Where the list of stands and PM2 have parted; read from this machine by default. */
    drift?: () => Promise<{ absent: string[]; unlisted: string[]; said: string } | null>;
  } = {},
): Promise<Line> {
  if ((input.uid ?? process.getuid?.() ?? -1) !== 0)
    return {
      subject: 'release memory',
      state: 'unknown',
      detail: 'read as the release owner',
    };
  const stateRoot =
    input.stateRoot === undefined ? await ownerStateRoot() : input.stateRoot;
  if (stateRoot === null)
    return {
      subject: 'release memory',
      state: 'unknown',
      detail: 'no release owner profile',
    };
  const said: string[] = [];
  try {
    const ownerRecords = path.join(stateRoot, RELEASE_MEMORY_PAUSES);
    const recover = input.recover ?? recoverReleaseMemoryPause;
    const started = await recover({
      records: ownerRecords,
      report: (line) => said.push(line.replace(/^→ release memory: /, '')),
    });
    if (input.recover === undefined) {
      // tolerates: node without a configured run-envelope policy; only the release-owner pause directory is checked.
      const nodePolicy = await readNodeRunPolicy().catch(() => null);
      const nodeRecords = nodePolicy
        ? path.join(
            nodePolicy.policy.admissionRoot ?? nodePolicy.stateRoot,
            RELEASE_MEMORY_PAUSES,
          )
        : null;
      if (nodeRecords !== null && nodeRecords !== ownerRecords) {
        started.push(
          ...(await recover({
            records: nodeRecords,
            report: (line) => said.push(line.replace(/^→ release memory: /, '')),
          })),
        );
      }
    }
    const drift = await (input.drift ?? machineListDrift)();
    const stands =
      said.length > 0
        ? said.join('; ')
        : started.length > 0
          ? `started ${started.join(', ')}`
          : 'no stand left paused by a release';
    return {
      subject: 'release memory',
      state: said.some((line) => /left (paused|down)/.test(line))
        ? 'bad'
        : said.some((line) => /not judged|cannot be read/.test(line)) ||
            (drift?.absent.length ?? 0) > 0
          ? 'unknown'
          : 'ok',
      detail: drift === null ? stands : `${stands}; ${drift.said}`,
    };
  } catch (error) {
    return {
      subject: 'release memory',
      state: 'bad',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
