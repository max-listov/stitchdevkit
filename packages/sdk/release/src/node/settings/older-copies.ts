import { mkdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  orNullWhenAbsent,
  readTextOrNull,
  statOrNull,
} from '../../../../src/fs-presence.ts';
import type { NodeSettings } from './contract.ts';
import {
  OLDER_FILES,
  OLDER_QUEUE_FILE,
  type OlderFile,
  type OlderValue,
} from './older-files.ts';
import { NODE_SETTINGS_FILE, olderSettingsPlaces } from './places.ts';

/*
 * The older files on the disk of a node: found, read, and written from its settings.
 */

/** The folder an older copy reads the files of the queue from: the first that holds its policy. */
async function olderQueueDirectory(directory: string): Promise<string> {
  const { queue } = olderSettingsPlaces(directory);
  for (const place of queue)
    if ((await readTextOrNull(path.join(place, OLDER_QUEUE_FILE))) !== null) return place;
  return queue.at(-1) ?? directory;
}

async function placeOf(file: OlderFile, directory: string): Promise<string> {
  return path.join(
    file.ofQueue
      ? await olderQueueDirectory(directory)
      : olderSettingsPlaces(directory).node,
    file.name,
  );
}

export interface OlderFileContent {
  readonly file: string;
  readonly text: string;
  readonly values: readonly OlderValue[];
}

/** One of the older files does not say what it should; nothing is taken from any of them. */
export class OlderSettingsUnreadable extends Error {
  readonly code = 'older-settings-unreadable';

  constructor(file: string, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(`older-settings-unreadable: ${file}: ${why}`, { cause });
    this.name = 'OlderSettingsUnreadable';
  }
}

/** Whether the queue of a node that keeps no budget lies beside the older files of the node itself. */
export async function olderQueueIsBesideNode(directory: string): Promise<boolean> {
  return (await olderQueueDirectory(directory)) === olderSettingsPlaces(directory).node;
}

/** Every older file of a node with what it gives, in the order an older copy trusts them. */
export async function readOlderFiles(directory: string): Promise<OlderFileContent[]> {
  const found: OlderFileContent[] = [];
  for (const older of OLDER_FILES) {
    const file = await placeOf(older, directory);
    const text = await readTextOrNull(file);
    if (text === null) continue;
    try {
      found.push({ file, text, values: older.valuesOf(JSON.parse(text)) });
    } catch (error) {
      throw new OlderSettingsUnreadable(file, error);
    }
  }
  return found;
}

const textOf = (document: object) => `${JSON.stringify(document, null, 2)}\n`;

/**
 * Write what older copies of DevKit read from the settings of the node, and take away a file the
 * settings no longer say anything for. A folder that is not there belongs to no older copy.
 */
export async function writeOlderFiles(
  directory: string,
  settings: NodeSettings,
): Promise<string[]> {
  const written: string[] = [];
  for (const older of OLDER_FILES) {
    const file = await placeOf(older, directory);
    const document = older.documentOf(settings);
    const held = await readTextOrNull(file);
    if (document === null) {
      if (held !== null) {
        await orNullWhenAbsent(() => unlink(file));
        written.push(file);
      }
      continue;
    }
    const text = textOf(document);
    if (held === text || !(await statOrNull(path.dirname(file)))?.isDirectory()) continue;
    await writeFileAtomic(file, text, { mode: 0o644, durability: 'directory' });
    written.push(file);
  }
  return written;
}

/**
 * What older copies of DevKit wrote into their files since the node wrote them.
 *
 * A stand registered by a project on an older version is added to the older file and nowhere else, and
 * the next write of the node would take it away again. The files are written from the settings after
 * every change, so one that says something else and is newer than the settings was written by somebody
 * else. One that is older was left behind by a change that was killed before it wrote the files: `behind`.
 */
export async function olderWrites(
  directory: string,
  settings: NodeSettings,
): Promise<{ changed: OlderFileContent[]; behind: string[] }> {
  const changed: OlderFileContent[] = [];
  const behind: string[] = [];
  const written = await stat(path.join(directory, NODE_SETTINGS_FILE), { bigint: true });
  for (const older of OLDER_FILES) {
    const file = await placeOf(older, directory);
    const text = await readTextOrNull(file);
    if (text === null) continue;
    const document = older.documentOf(settings);
    if (document !== null && textOf(document) === text) continue;
    try {
      const values = older.valuesOf(JSON.parse(text));
      const mine =
        document === null ? [] : older.valuesOf(JSON.parse(JSON.stringify(document)));
      if (sameValues(values, mine)) continue;
      if ((await stat(file, { bigint: true })).mtimeNs < written.mtimeNs)
        behind.push(file);
      else changed.push({ file, text, values });
    } catch (error) {
      throw new OlderSettingsUnreadable(file, error);
    }
  }
  return { changed, behind };
}

const sameValues = (left: readonly OlderValue[], right: readonly OlderValue[]) => {
  const plain = (values: readonly OlderValue[]) =>
    values
      .map(({ name, key, value }) => canonicalDigest({ name, key: key ?? null, value }))
      .sort()
      .join('\n');
  return plain(left) === plain(right);
};

/** Keep the text of a file that is about to be written over. */
export async function keepOlderFile(
  folder: string,
  { file, text }: OlderFileContent,
  now: Date,
): Promise<void> {
  await mkdir(folder, { recursive: true });
  const stamp = now.toISOString().replaceAll(/[-:]|\.\d+/g, '');
  const kept = path.join(folder, `${stamp}-${path.basename(file)}`);
  await writeFileAtomic(kept, text, { mode: 0o644, durability: 'directory' });
}
