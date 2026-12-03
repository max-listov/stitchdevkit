import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nodeZoneFile } from '../../packages/sdk/release/src/node/zone.ts';

/**
 * Write the zone mark of the machine under `targetRoot` as its enrollment would, or remove it
 * with `null`. The text is written as given, so a test can also lay down a mark that is wrong.
 */
export async function writeNodeZone(
  targetRoot: string,
  text: string | null,
): Promise<string> {
  const file = nodeZoneFile(targetRoot);
  if (text === null) {
    await rm(file, { force: true });
    return file;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}
