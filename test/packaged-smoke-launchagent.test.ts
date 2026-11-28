import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type SmokeLaunchAgent,
  withSmokeLaunchAgent,
} from '../scripts/packaged-smoke-launchagent.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const root = temporaryRoots();
async function agent(): Promise<SmokeLaunchAgent> {
  return {
    uid: 501,
    label: 'example.smoke',
    plistFile: path.join(await root('smoke-agent-'), 'agent.plist'),
  };
}
const absent = {
  code: 0,
  stdout: 'gui/501 = {\nservices = {\n - 0 unrelated.agent\n}\n}\n',
  stderr: '',
};

test('success and already absent bootout require complete exact-domain absence', async () => {
  for (const bootout of [0, 113]) {
    const owned = await agent();
    const calls: string[][] = [];
    const value = await withSmokeLaunchAgent(
      owned,
      async () => 'passed',
      async (args) => {
        calls.push(args);
        return args[0] === 'print'
          ? absent
          : { code: args[0] === 'bootout' ? bootout : 0, stdout: '', stderr: '' };
      },
    );
    expect(value).toBe('passed');
    expect(calls).toEqual([
      ['bootstrap', 'gui/501', owned.plistFile],
      ['bootout', 'gui/501/example.smoke'],
      ['print', 'gui/501'],
    ]);
    expect(await Bun.file(owned.plistFile).exists()).toBeFalse();
  }
});

test('acquisition never removes a preexisting plist or commands its job', async () => {
  const owned = await agent();
  await writeFile(owned.plistFile, 'foreign');
  let calls = 0;
  await expect(
    withSmokeLaunchAgent(
      owned,
      async () => {
        throw new Error('unexpected callback');
      },
      async () => {
        calls++;
        return absent;
      },
    ),
  ).rejects.toThrow();
  expect(calls).toBe(0);
  expect(await readFile(owned.plistFile, 'utf8')).toBe('foreign');
});

test('partial write, bootstrap exception and callback failure retain original errors and clean owned files', async () => {
  for (const stage of [
    'write',
    'bootstrap',
    'bootstrap refusal',
    'bootstrap timeout',
    'runner preparation',
    'caller validation',
    'smoke',
  ]) {
    const owned = await agent();
    const failure = new Error(stage);
    await expect(
      withSmokeLaunchAgent(
        owned,
        async () => {
          throw failure;
        },
        async (args) => {
          if (args[0] === 'bootstrap' && stage === 'bootstrap') throw failure;
          if (args[0] === 'bootstrap' && stage === 'bootstrap timeout') throw failure;
          if (args[0] === 'bootstrap' && stage === 'bootstrap refusal')
            return { code: 1, stdout: '', stderr: stage };
          return absent;
        },
        async (file, text) => {
          await file.writeFile(stage === 'write' ? 'partial' : text);
          if (stage === 'write') throw failure;
        },
      ),
    ).rejects.toThrow(stage);
    expect(await Bun.file(owned.plistFile).exists()).toBeFalse();
  }
});

test('loaded idle job, malformed inventory and permission refusal cannot turn failed bootout green', async () => {
  for (const inventory of [
    { ...absent, stdout: 'gui/501 = {\n services = {\n - 0 example.smoke\n}\n}\n' },
    { ...absent, stdout: 'gui/501 = {\n services = {\n malformed row\n}\n}\n' },
    { ...absent, stdout: 'no services block' },
    { ...absent, stdout: 'gui/999 = {\n services = {\n}\n}\n' },
    { ...absent, stdout: 'gui/501 = {\n services = {\n} malformed\n}\n' },
    { ...absent, stdout: 'gui/501 = {\n services = {\n}\n services = {\n}\n}\n' },
    { code: 1, stdout: '', stderr: 'permission denied' },
  ]) {
    const owned = await agent();
    const original = new Error('smoke failed');
    let caught: unknown;
    try {
      await withSmokeLaunchAgent(
        owned,
        async () => {
          throw original;
        },
        async (args) =>
          args[0] === 'print'
            ? inventory
            : { code: args[0] === 'bootstrap' ? 0 : 1, stdout: '', stderr: 'refused' },
        undefined,
        /* A label that stays listed past the wait is a leak, whatever the wait. */
        { waitMs: 0, pause: async () => {} },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    if (!(caught instanceof AggregateError)) throw new Error('Both failures required');
    expect(caught.errors[0]).toBe(original);
    expect(String(caught.errors[1])).toContain(`gui/${owned.uid}/${owned.label}`);
    expect(String(caught.errors[1])).toContain(owned.plistFile);
    expect(await Bun.file(owned.plistFile).exists()).toBeFalse();
  }
});

test('failed cleanup refuses successful action and attempts plist cleanup after command exception', async () => {
  const owned = await agent();
  await expect(
    withSmokeLaunchAgent(
      owned,
      async () => 'success',
      async (args) => {
        if (args[0] === 'bootout') throw new Error('launchctl timed out');
        return absent;
      },
    ),
  ).rejects.toThrow('smoke-launchagent-cleanup-failed');
  expect(await Bun.file(owned.plistFile).exists()).toBeFalse();
});

test('filesystem cleanup failure is retained alongside primary failure', async () => {
  const owned = await agent();
  const failure = new Error('primary');
  let caught: unknown;
  try {
    await withSmokeLaunchAgent(
      owned,
      async () => {
        await rm(owned.plistFile);
        await mkdir(owned.plistFile);
        await writeFile(path.join(owned.plistFile, 'state'), 'keep');
        throw failure;
      },
      async () => absent,
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AggregateError);
  if (!(caught instanceof AggregateError)) throw new Error('Both failures required');
  expect(caught.errors[0]).toBe(failure);
  expect(await readFile(path.join(owned.plistFile, 'state'), 'utf8')).toBe('keep');
});

/*
 * launchd takes a running job down by signalling it and waiting up to its ExitTimeOut, so the
 * label stays listed for a while after `bootout`. On a Mac one run in 38 read that window as a
 * leak. The inventory is asked again until the label is gone.
 */
test('a job still exiting after bootout is waited for, and its absence then proved', async () => {
  const owned = await agent();
  let prints = 0;
  const pauses: number[] = [];
  const value = await withSmokeLaunchAgent(
    owned,
    async () => 'passed',
    async (args) => {
      if (args[0] !== 'print') return { code: 0, stdout: '', stderr: '' };
      prints += 1;
      return prints < 3
        ? { ...absent, stdout: 'gui/501 = {\n services = {\n - 0 example.smoke\n}\n}\n' }
        : absent;
    },
    undefined,
    { waitMs: 30_000, pause: async () => void pauses.push(prints) },
  );
  expect(value).toBe('passed');
  expect(prints).toBe(3);
  expect(pauses).toEqual([1, 2]);
  expect(await Bun.file(owned.plistFile).exists()).toBeFalse();
});
