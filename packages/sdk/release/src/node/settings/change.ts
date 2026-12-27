import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  AnyProgramSettings,
  ProgramFolders,
  ProgramSettings,
} from 'stitchkit/program';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import { readNodeProfileStateRoot } from '../profile-state-root.ts';
import { type NodeSettingChecks, UNCHECKED_NODE_SETTINGS } from './checks.ts';
import type { NodeSettingSchemas } from './contract.ts';
import { defineNodeSettings } from './definitions.ts';
import {
  keepOlderFile,
  type OlderFileContent,
  olderQueueIsBesideNode,
  olderWrites,
  readOlderFiles,
  writeOlderFiles,
} from './older-copies.ts';
import { OLDER_QUEUE_FILE, type OlderValue } from './older-files.ts';
import { takeOlderProfile } from './older-profile.ts';
import {
  accountStateDirectory,
  NODE_PROFILE_FILE,
  NODE_SETTINGS_FILE,
  olderSettingsPlaces,
} from './places.ts';

/** Under the state folder of a node: what the older files held before the node wrote them. */
const OLDER_FILES_KEPT = 'settings-before';
const CHANGE_LOCK = 'settings-change.lock';

/**
 * One change of a node at a time, the files of older versions included: a program that read them between
 * the two writes would take them for the word of an older DevKit and undo the change.
 */
async function withNodeSettingsLock<T>(
  { state }: ProgramFolders,
  change: () => Promise<T>,
): Promise<T> {
  await mkdirExactMode(state, { mode: 0o755, recursive: true });
  return await withKernelFileLock(path.join(state, CHANGE_LOCK), change);
}

/**
 * The settings of a node for a program that changes them: a new value is judged by the machine, and
 * once it is written the files that older copies of DevKit read are written from it.
 */
export function changeableNodeSettings(input: {
  folders: ProgramFolders;
  checks?: NodeSettingChecks;
}): ProgramSettings<NodeSettingSchemas> {
  const settings = settingsWithOlderFiles(input);
  return {
    ...settings,
    change: (changes, note) =>
      withNodeSettingsLock(input.folders, () => settings.change(changes, note)),
  };
}

function settingsWithOlderFiles(input: {
  folders: ProgramFolders;
  checks?: NodeSettingChecks;
}): ProgramSettings<NodeSettingSchemas> {
  return defineNodeSettings({
    folders: input.folders,
    checks: input.checks ?? UNCHECKED_NODE_SETTINGS,
    async confirm(values) {
      await writeOlderFiles(input.folders.config, values);
      return undefined;
    },
  });
}

/** The folder the queue of a node is kept in although no older file names it. */
async function unnamedQueueFolder(
  directory: string,
  files: readonly OlderFileContent[],
): Promise<OlderValue[]> {
  const queue = files.find(({ file }) => path.basename(file) === OLDER_QUEUE_FILE);
  if (queue === undefined || accountStateDirectory(directory) === null) return [];
  if (queue.values.some(({ name }) => name === 'queue-folder')) return [];
  if (!(await olderQueueIsBesideNode(directory))) return [];
  const { node } = olderSettingsPlaces(directory);
  const root = await readNodeProfileStateRoot(path.join(directory, NODE_PROFILE_FILE));
  return [{ name: 'queue-folder', value: root ?? node }];
}

/**
 * Bring what lies in the files of older versions into the settings of the node.
 *
 * The first call moves everything a node was set to before `settings.json`: nothing is judged again,
 * because the node works with these values already, and the queue stays in its folder, so a run that
 * holds a place or waits for one is not touched. A later call takes only what an older copy of DevKit
 * wrote since. The text of every file is kept in the state folder first. Returns a line per file. Two
 * programs that start together move a node once: the second waits, and finds it moved.
 */
export async function takeOlderSettings(folders: ProgramFolders): Promise<string[]> {
  return await withNodeSettingsLock(folders, () => moveOlderSettings(folders));
}

async function writeOlderValues(
  settings: AnyProgramSettings,
  values: readonly OlderValue[],
  { lists, why }: { lists: boolean; why: string },
): Promise<void> {
  await settings.change(
    [
      ...(lists ? [{ name: 'priorities', reset: true } as const] : []),
      ...values.map(({ name, key, value }) => ({
        name,
        value,
        ...(key === undefined ? {} : { key }),
      })),
    ],
    { why },
  );
}

async function moveOlderSettings(folders: ProgramFolders): Promise<string[]> {
  const directory = folders.config;
  const profile = await takeOlderProfile(directory);
  const settings = settingsWithOlderFiles({ folders });
  const moved = existsSync(path.join(directory, NODE_SETTINGS_FILE));
  let files: OlderFileContent[];
  if (moved) {
    const { changed, behind } = await olderWrites(directory, settings.read());
    /* With something to take, the change that takes it writes every file. */
    if (changed.length === 0 && behind.length > 0)
      await writeOlderFiles(directory, settings.read());
    files = changed;
  } else {
    files = await readOlderFiles(directory);
    /* A node with a budget never read the policy of a queue without one. */
    if (files.some(({ file }) => path.basename(file) === 'run-envelope.json'))
      files = files.filter(({ file }) => path.basename(file) !== OLDER_QUEUE_FILE);
  }
  if (files.length === 0) return profile;
  const now = new Date();
  for (const file of files)
    await keepOlderFile(path.join(folders.state, OLDER_FILES_KEPT), file, now);
  const values = [
    ...files.flatMap((file) => file.values),
    ...(moved ? [] : await unnamedQueueFolder(directory, files)),
  ];
  const reasons = values.flatMap(({ key, why }) =>
    key === undefined || why === undefined ? [] : [`${key}: ${why}`],
  );
  /* Priorities are the one list an older file gives by entries, and it gives the whole list. */
  const lists = moved && values.some(({ name }) => name === 'priorities');
  const why = [
    `${moved ? 'written by an older DevKit in' : 'moved from'} ${files.map(({ file }) => file).join(', ')}`,
    ...reasons,
  ].join('; ');
  await writeOlderValues(settings, values, { lists, why });
  return [
    ...profile,
    ...files.map(
      ({ file }) => `${file}: ${moved ? 'an older DevKit changed it; taken' : 'moved'}`,
    ),
  ];
}
