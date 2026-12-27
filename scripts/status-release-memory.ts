import path from 'node:path';
import { hostAppsPlatformPaths } from '../packages/sdk/release/src/host-apps/paths.ts';
import {
  RELEASE_MEMORY_PAUSES,
  readReleaseMemory,
  recoverReleaseMemoryPause,
} from '../packages/sdk/release/src/node/memory/stand-pause.ts';
import { releaseMemoryListDrift } from '../packages/sdk/release/src/node/policy/release-memory-contract.ts';
import { readNodeRunPolicy } from '../packages/sdk/release/src/node/run-policy.ts';
import type { Line } from './status-line.ts';

/** The drift of this machine's own list; a machine that names no stands has none. */
async function machineListDrift() {
  const memory = readReleaseMemory(path.dirname(hostAppsPlatformPaths({}).profileFile));
  return memory === null ? null : await releaseMemoryListDrift(memory);
}

/**
 * A list that names a stand the declared supervisor does not hold is not green: the entry frees
 * nothing, and the person who reads it believes it does. Unlisted stands are said and judged no
 * worse.
 *
 * Stands a release paused and never returned are started here too, so a status read after an
 * interrupted release brings them back without waiting for the next release. Only the release
 * owner (root) holds the records and the stands.
 */
/** Where this node records the stands a run paused: under its run admission root. */
async function nodePauseRecords(): Promise<string | null> {
  const nodePolicy = await readNodeRunPolicy();
  return nodePolicy === null
    ? null
    : path.join(
        nodePolicy.policy.admissionRoot ?? nodePolicy.stateRoot,
        RELEASE_MEMORY_PAUSES,
      );
}

export async function releaseMemoryLine(
  input: {
    uid?: number;
    /** The pause records; `null` on a node that keeps none. Read from the node policy by default. */
    records?: string | null;
    recover?: typeof recoverReleaseMemoryPause;
    drift?: () => Promise<{ absent: string[]; unlisted: string[]; said: string } | null>;
  } = {},
): Promise<Line> {
  if ((input.uid ?? process.getuid?.() ?? -1) !== 0)
    return {
      subject: 'release memory',
      state: 'unknown',
      detail: 'read as root: development stands and their pause records are root-owned',
    };
  let records = input.records;
  try {
    records ??= await nodePauseRecords();
  } catch (error) {
    return {
      subject: 'release memory',
      state: 'unknown',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (records === null)
    return {
      subject: 'release memory',
      state: 'ok',
      detail: 'this node declares no run policy, so no run pauses a stand',
    };
  const said: string[] = [];
  try {
    const started = await (input.recover ?? recoverReleaseMemoryPause)({
      records,
      report: (line) => said.push(line.replace(/^→ release memory: /, '')),
    });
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
