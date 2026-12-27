import { describe, expect, test } from 'bun:test';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readTextOrNull } from '../../src/fs-presence.ts';
import { readNodeRunPriority } from '../src/node/run-priorities.ts';
import { readNodeRunQueuePolicy } from '../src/node/run-queue-policy.ts';
import { moveOlderSettingsBeforeRun } from '../src/node/settings/before-run.ts';
import {
  changeableNodeSettings,
  takeOlderSettings,
} from '../src/node/settings/change.ts';
import { UNCHECKED_NODE_SETTINGS } from '../src/node/settings/checks.ts';
import { nodeFoldersAt, readNodeSettings } from '../src/node/settings/node-settings.ts';
import { baseProfile } from './fixtures/node-profile-file.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

async function put(directory: string, files: Record<string, unknown>) {
  await mkdir(directory, { recursive: true });
  for (const [name, document] of Object.entries(files))
    await writeFile(path.join(directory, name), JSON.stringify(document));
}
const read = async (...file: string[]) =>
  JSON.parse(await readFile(path.join(...file), 'utf8'));

const envelope = {
  schema: 'node-run-envelope/v2',
  policy: {
    budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 128 },
    concurrentRuns: 2,
    placement: { manager: 'system', slice: 'dev-workload.slice', slicePercent: 90 },
  },
};
const priorities = (priority: number) => ({
  schema: 'node-run-priorities/v1',
  projects: [{ project: 'sample-app', priority, reason: 'its release goes first' }],
});

/** A machine an older DevKit was installed on, with every setting in a file of its own. */
async function machine() {
  const root = await tempRoot('older-machine-');
  const directory = path.join(root, 'etc/stitchdevkit');
  await put(directory, {
    'apps-profile.json': { ...baseProfile, stateRoot: path.join(root, 'apps-state') },
    'run-envelope.json': envelope,
    'run-priorities.json': priorities(10),
    'disk-guard.json': { schema: 'node-disk-guard/v1', minFreeGb: 10 },
    'release-memory.json': {
      schema: 'release-memory/v1',
      pauseSystemd: [{ unit: 'dev-web.service', reason: 'holds 3 GiB' }],
      systemdSlice: 'dev-stands.slice',
    },
    'traffic-switch.json': {
      schema: 'node-traffic-switch/v1',
      listen: '127.0.0.1:18080',
    },
  });
  return { root, directory, folders: nodeFoldersAt(directory) };
}

describe('a machine keeps what it was set to before settings.json', () => {
  test('until they move a reader refuses, and after the move every value holds', async () => {
    const { root, directory, folders } = await machine();
    expect(() => readNodeSettings(directory, () => null)).toThrow(
      'node-settings-not-moved',
    );
    await takeOlderSettings(folders);
    expect(
      readNodeSettings(directory, (settings) => ({
        places: settings.places,
        budget: settings['run-budget'],
        slice: settings['run-slice'],
        priorities: settings.priorities,
        disk: settings['free-disk'],
        pause: settings['pause-stands'],
        switch: settings['traffic-switch'],
      })),
    ).toEqual({
      places: 2,
      budget: envelope.policy.budget,
      slice: { slice: 'dev-workload.slice', slicePercent: 90 },
      priorities: { 'sample-app': 10 },
      disk: 10,
      pause: { 'dev-web.service': 'holds 3 GiB' },
      switch: { listen: '127.0.0.1:18080' },
    });
    const kept = await readdir(
      path.join(root, 'var/lib/stitchdevkit/state/settings-before'),
    );
    expect(kept.map((name) => name.replace(/^[^-]*-/, '')).sort()).toEqual([
      'disk-guard.json',
      'release-memory.json',
      'run-envelope.json',
      'run-priorities.json',
      'traffic-switch.json',
    ]);
    /* A second call finds nothing to take. */
    expect(await takeOlderSettings(folders)).toEqual([]);
  });

  test('a copy of an older DevKit reads every change in the file it knows', async () => {
    const { directory, folders } = await machine();
    await takeOlderSettings(folders);
    await changeableNodeSettings({ folders }).change(
      [
        { name: 'places', value: 1 },
        { name: 'priorities', key: 'sample-app', value: 70 },
        { name: 'free-disk', reset: true },
      ],
      { why: 'the test' },
    );
    expect((await read(directory, 'run-envelope.json')).policy).toEqual({
      ...envelope.policy,
      concurrentRuns: 1,
    });
    expect((await read(directory, 'run-priorities.json')).projects[0].priority).toBe(70);
    expect(await readTextOrNull(path.join(directory, 'disk-guard.json'))).toBeNull();
  });

  test('what an older copy writes afterwards is taken, and nothing beside it changes', async () => {
    const { directory, folders } = await machine();
    await takeOlderSettings(folders);
    await put(directory, {
      'release-memory.json': {
        schema: 'release-memory/v1',
        pauseSystemd: [
          { unit: 'dev-web.service', reason: 'holds 3 GiB' },
          { unit: 'dev-api.service', reason: 'a stand of an older project' },
        ],
        systemdSlice: 'dev-stands.slice',
      },
      'run-priorities.json': {
        schema: 'node-run-priorities/v1',
        projects: [{ project: 'other-app', priority: 5, reason: 'r' }],
      },
    });
    expect(await takeOlderSettings(folders)).toHaveLength(2);
    expect(
      readNodeSettings(directory, (settings) => [
        Object.keys(settings['pause-stands']),
        settings.priorities,
        settings.places,
      ]),
    ).toEqual([['dev-web.service', 'dev-api.service'], { 'other-app': 5 }, 2]);
  });

  test('the first run of a newer project moves an older node, once for two that start together', async () => {
    const { directory } = await machine();
    const lines: string[] = [];
    const start = () =>
      moveOlderSettingsBeforeRun({
        profileFile: path.join(directory, 'profile.json'),
        report: (line) => void lines.push(line),
      });
    await Promise.all([start(), start()]);
    expect(readNodeSettings(directory, (settings) => settings.places)).toBe(2);
    const moved = lines.filter((line) => line.includes('run-envelope.json'));
    expect(moved).toEqual([
      `→ settings: ${path.join(directory, 'run-envelope.json')}: moved`,
    ]);
    lines.length = 0;
    await start();
    expect(lines).toEqual([]);
  });

  test('a file nobody can read stops the move by name and moves nothing', async () => {
    const { directory, folders } = await machine();
    await writeFile(path.join(directory, 'disk-guard.json'), '{ broken');
    await expect(takeOlderSettings(folders)).rejects.toThrow(
      /older-settings-unreadable: .*disk-guard\.json/,
    );
    expect(await readTextOrNull(path.join(directory, 'settings.json'))).toBeNull();
    expect(() => readNodeSettings(directory, () => null)).toThrow(
      'node-settings-not-moved',
    );
  });

  test('a change killed before it wrote the older files is kept, and the files are written again', async () => {
    const { directory, folders } = await machine();
    await takeOlderSettings(folders);
    const file = path.join(directory, 'disk-guard.json');
    const before = await readFile(file, 'utf8');
    await changeableNodeSettings({ folders }).change([{ name: 'free-disk', value: 30 }], {
      why: 'the test',
    });
    /* What the disk holds when the program dies between the two writes: the file is the older one. */
    await writeFile(file, before);
    await utimes(file, new Date(0), new Date(0));
    expect(await takeOlderSettings(folders)).toEqual([]);
    expect(readNodeSettings(directory, (settings) => settings['free-disk'])).toBe(30);
    expect((await read(file)).minFreeGb).toBe(30);

    /* The same text written after the change is the word of an older DevKit. */
    await writeFile(file, before);
    expect(await takeOlderSettings(folders)).toHaveLength(1);
    expect(readNodeSettings(directory, (settings) => settings['free-disk'])).toBe(10);
  });

  test('nobody reads the older files while a change is not finished', async () => {
    const { folders } = await machine();
    await takeOlderSettings(folders);
    const order: string[] = [];
    const judged = Promise.withResolvers<undefined>();
    const asked = Promise.withResolvers<void>();
    const change = changeableNodeSettings({
      folders,
      checks: {
        ...UNCHECKED_NODE_SETTINGS,
        runs() {
          asked.resolve();
          return judged.promise;
        },
      },
    })
      .change([{ name: 'places', value: 1 }], { why: 'the test' })
      .then(() => order.push('changed'));
    await asked.promise;
    const take = takeOlderSettings(folders).then(() => order.push('taken'));
    // sleeps: the window in which a reader that does not wait would be done.
    await Bun.sleep(300);
    judged.resolve(undefined);
    await Promise.all([change, take]);
    expect(order).toEqual(['changed', 'taken']);
  });

  test('the profile moves beside the settings, and an older reader and an older writer both reach it', async () => {
    const { directory, folders } = await machine();
    const older = path.join(directory, 'apps-profile.json');
    const profile = path.join(directory, 'profile.json');
    await takeOlderSettings(folders);
    expect((await lstat(older)).isSymbolicLink()).toBe(true);
    expect(path.resolve(directory, await readlink(older))).toBe(profile);
    expect(await read(older)).toEqual(await read(profile));

    /* An older installer replaces the link with a file of its own. */
    await rm(older);
    await put(directory, { 'apps-profile.json': { ...baseProfile, nodeId: 'renamed' } });
    expect(await takeOlderSettings(folders)).toHaveLength(1);
    expect((await read(profile)).nodeId).toBe('renamed');
    expect((await lstat(older)).isSymbolicLink()).toBe(true);
  });
});

/** An account whose older DevKit kept its settings in two folders under its home. */
async function account() {
  const home = await tempRoot('older-account-');
  const directory = path.join(home, '.config/stitchdevkit');
  const node = path.join(home, 'Library/Application Support/StitchDevKit/apps');
  const state = path.join(home, '.local/state/stitchdevkit');
  const profileFile = path.join(directory, 'profile.json');
  await put(node, { 'profile.json': { ...baseProfile, stateRoot: node } });
  return { directory, node, state, profileFile, folders: nodeFoldersAt(directory) };
}

describe('an account has one folder of settings where it had two', () => {
  test('the queue stays in the folder its runs wait in, and the priorities a person wrote are the ones it reads', async () => {
    const place = await account();
    await put(place.state, {
      'run-queue-policy.json': { schema: 'node-run-queue/v1', concurrentRuns: 1 },
    });
    /* The two folders of one node: the command wrote here, and the queue read there. */
    await put(place.node, {
      'disk-guard.json': { schema: 'node-disk-guard/v1', minFreeGb: 10 },
    });
    await takeOlderSettings(place.folders);
    expect(await readNodeRunQueuePolicy(place.profileFile)).toMatchObject({
      concurrentRuns: 1,
      stateRoot: place.state,
    });
    await changeableNodeSettings({ folders: place.folders }).change(
      [{ name: 'priorities', key: 'sample-app', value: 80 }],
      { why: 'the test' },
    );
    expect(readNodeRunPriority('sample-app', place.directory)).toBe(80);
    /* An older copy in a project reads its queue files where it always did. */
    expect((await read(place.state, 'run-priorities.json')).projects[0]).toMatchObject({
      project: 'sample-app',
      priority: 80,
    });
    expect((await read(place.node, 'disk-guard.json')).minFreeGb).toBe(10);
  });

  test('a queue that lay beside the profile stays there', async () => {
    const place = await account();
    await put(place.node, {
      'run-queue-policy.json': { schema: 'node-run-queue/v1', concurrentRuns: 2 },
    });
    await takeOlderSettings(place.folders);
    expect(await readNodeRunQueuePolicy(place.profileFile)).toMatchObject({
      concurrentRuns: 2,
      stateRoot: place.node,
    });
  });

  test('an account nobody set anything for keeps its profile and has no queue', async () => {
    const place = await account();
    await takeOlderSettings(place.folders);
    expect(await read(place.profileFile)).toMatchObject({ stateRoot: place.node });
    expect(await readNodeRunQueuePolicy(place.profileFile)).toBeNull();
    await writeNodeSettings(place.directory, { places: 1 });
    expect(await readNodeRunQueuePolicy(place.profileFile)).toMatchObject({
      stateRoot: place.state,
    });
  });
});
