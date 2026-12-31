import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { NODE_SETTINGS_FILE } from '../../src/node/settings/places.ts';

/**
 * Give a node of a test its settings, beside those it has already; `undefined` takes one away.
 *
 * The values are written as they are, so a test can hand the node one that no command would accept.
 */
export async function writeNodeSettings(
  directory: string,
  settings: Readonly<Record<string, unknown>>,
): Promise<string> {
  const file = path.join(directory, NODE_SETTINGS_FILE);
  const held: Record<string, unknown> = JSON.parse((await readTextOrNull(file)) ?? '{}');
  await mkdir(directory, { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify({ ...held, ...settings }, null, 2)}\n`, {
    mode: 0o644,
  });
  return file;
}

/**
 * A node staged under `nodeRoot` that keeps a queue without a budget: `places` runs at once, by file
 * locks alone. The load of the real machine is not asked, or a busy one would hold back the runs of a
 * test. Returns the folder of the queue.
 */
export async function stageRunQueue(nodeRoot: string, places: number): Promise<string> {
  const queue = path.join(nodeRoot, 'run-queue');
  await mkdir(queue, { recursive: true });
  const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  await writeNodeSettings(path.dirname(profileFile), {
    places,
    'queue-folder': queue,
    'load-limit': 0,
  });
  return queue;
}
