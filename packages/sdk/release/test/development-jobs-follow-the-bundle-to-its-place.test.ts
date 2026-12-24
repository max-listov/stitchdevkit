import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MacosCommandRunner } from 'stitchkit/service-host/macos';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { CommandOutcome } from '../../src/command.ts';
import { parsePlistDict } from '../src/desktop/plist.ts';
import {
  describeBundleMove,
  moveToServiceBundle,
} from '../src/host-apps/macos-bundle/move.ts';
import {
  devkitBundlePaths,
  previousDevkitBundlePaths,
} from '../src/host-apps/macos-bundle/paths.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { nodeUpdateLaunchAgentForms } from '../src/node/update/launch-agent.ts';
import {
  renderManagedLaunchdPlist,
  stampManagedLaunchdPlist,
} from '../src/supervisor/launchd-managed-plist.ts';

/*
 * The signed bundle every development job starts through stood in ~/Applications, so the list of apps
 * showed a program with no window. It stands in ~/.local/libexec now, and the jobs an earlier DevKit
 * wrote have to follow it in one operation, or stay exactly as they were.
 */

const tempRoot = temporaryRoots();
const IDENTIFIER = 'com.stitchdevkit.agent';
const UID = 501;
const DOMAIN = `gui/${UID}`;
const said = (exitCode: number, stdout = '', stderr = ''): CommandOutcome => ({
  exitCode,
  signal: null,
  descendantsStopped: false,
  stdout: new TextEncoder().encode(stdout),
  stderr: new TextEncoder().encode(stderr),
});

interface Job {
  program: string;
  plist: string;
  state: 'running' | 'not running' | 'spawn scheduled';
  pid: number | null;
  /** Each reading finds another process: the program ends as soon as it starts. */
  restarting?: boolean;
}

/** An account with the bundle at its previous place and a launchd that keeps its jobs. */
async function account() {
  const home = await tempRoot('bundle-move-');
  const agentsDir = path.join(home, 'Library/LaunchAgents');
  const previous = previousDevkitBundlePaths(home);
  const current = devkitBundlePaths(home);
  await mkdir(agentsDir, { recursive: true });
  await mkdir(previous.macOsPath, { recursive: true });
  await writeFile(previous.infoPlistPath, 'fixture');
  const jobs = new Map<string, Job>();
  const disabled = new Set<string>();
  const calls: string[] = [];
  /** What becomes of a label's job when it starts from the bundle's present place. */
  const broken = new Map<string, 'not running' | 'spawn scheduled' | 'restarting'>();
  let nextPid = 100;
  const load = async (plist: string, start: boolean) => {
    const dict = parsePlistDict(await readFile(plist, 'utf8'));
    const label = dict.get('Label');
    const args = dict.get('ProgramArguments');
    const program = args?.kind === 'array' ? args.items[0] : undefined;
    if (label?.kind !== 'string' || program?.kind !== 'string') throw new Error(plist);
    const fails =
      program.value === current.executablePath ? broken.get(label.value) : undefined;
    const atLoad = dict.get('RunAtLoad');
    const runs = start || (atLoad?.kind === 'boolean' && atLoad.value);
    jobs.set(label.value, {
      program: program.value,
      plist,
      state: !runs ? 'not running' : !fails || fails === 'restarting' ? 'running' : fails,
      pid: runs && (!fails || fails === 'restarting') ? nextPid++ : null,
      ...(fails === 'restarting' ? { restarting: true } : {}),
    });
  };
  const runLaunchctl = async (args: readonly string[]) => {
    calls.push(args.join(' '));
    const [command, target = '', file = ''] = args;
    const label = target.split('/').at(-1) ?? '';
    const job = jobs.get(label);
    if (command === 'print' && target === DOMAIN) return said(0, `${DOMAIN} = {\n}\n`);
    if (command === 'print' && job?.restarting) job.pid = nextPid++;
    if (command === 'print')
      return job
        ? said(
            0,
            [
              `${target} = {`,
              `\tpath = ${job.plist}`,
              `\tstate = ${job.state}`,
              `\tprogram = ${job.program}`,
              ...(job.pid === null ? ['\tlast exit code = 78'] : [`\tpid = ${job.pid}`]),
              '}',
              '',
            ].join('\n'),
          )
        : said(113, '', 'Could not find service');
    if (command === 'print-disabled')
      return said(
        0,
        `disabled services = {\n${[...disabled].map((one) => `\t"${one}" => disabled\n`).join('')}}\n`,
      );
    if (command === 'list')
      return said(0, [...jobs.keys()].map((one) => `-\t0\t${one}\n`).join(''));
    if (command === 'enable') disabled.delete(label);
    if (command === 'disable') disabled.add(label);
    if (command === 'bootout') jobs.delete(label);
    if (command === 'bootstrap') await load(file, false);
    if (command === 'kickstart') {
      const started = jobs.get(args.at(-1)?.split('/').at(-1) ?? '');
      if (started) await load(started.plist, true);
    }
    return said(0);
  };
  /** The program file each process was started from: a job keeps its own when the bundle is replaced. */
  const files = new Map<number, string>();
  const removed: string[] = [];
  const runner: MacosCommandRunner = {
    async runCommand(executable, args) {
      if (args.includes('CFBundleIdentifier'))
        return { exitCode: 0, stdout: `${IDENTIFIER}\n`, stderr: '' };
      if (args.includes('CFBundleExecutable'))
        return { exitCode: 0, stdout: 'stitchdevkit-launcher\n', stderr: '' };
      if (executable.endsWith('lsregister')) removed.push(args.join(' '));
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  /** A job as an earlier DevKit wrote it, loaded or not. */
  const write = async (
    name: string,
    options: {
      stand?: 'service' | 'job';
      root?: string;
      runAtLoad?: boolean;
      loaded?: boolean;
    } = {},
  ) => {
    const { stand, root = home, runAtLoad = true, loaded = true } = options;
    const label = `com.stitchdevkit.${stand ? 'dev' : 'process'}.${name}`;
    const log = path.join(home, `${name}.log`);
    const xml = await renderManagedLaunchdPlist({
      label,
      programArguments: ['/opt/homebrew/bin/bun', 'run', `${name}.ts`],
      launcher: { executable: previous.executablePath, bundleIdentifier: IDENTIFIER },
      workingDirectory: root,
      homeDir: home,
      runAtLoad,
      keepAlive: false,
      standardOutPath: log,
      standardErrorPath: log,
    });
    const plist = path.join(agentsDir, `${label}.plist`);
    const owned = stand
      ? stampManagedLaunchdPlist(xml, 'dev-stand', {
          id: 'stand',
          role: name,
          root,
          unit: `${name}.service`,
          kind: stand,
          logPath: log,
        })
      : stampManagedLaunchdPlist(xml, 'quick-run', {
          name,
          cwd: root,
          executable: 'bun',
          args: ['run', `${name}.ts`],
          env: {},
          envFile: null,
          port: null,
          memoryMb: 512,
          cpuPercent: 100,
          restart: 'on-failure',
          logPath: log,
        });
    await writeFile(plist, owned.contents);
    if (loaded) await load(plist, false);
    return { label, plist };
  };
  return {
    home,
    previous,
    current,
    jobs,
    disabled,
    broken,
    calls,
    removed,
    write,
    files,
    move: () =>
      moveToServiceBundle({
        homeDirectory: home,
        readProgramFiles: async (pid) => files.get(pid) ?? '',
        uid: UID,
        runLaunchctl,
        runner,
        sleep: async () => {},
      }),
  };
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

describe('the development jobs of an account whose bundle moved', () => {
  test('all start from its present place, each in the state it had, and the previous app is gone', async () => {
    const mac = await account();
    const api = await mac.write('api');
    const web = await mac.write('web', { stand: 'service' });
    const stopped = await mac.write('stopped', { loaded: false });
    const manual = await mac.write('manual', { runAtLoad: false });
    mac.disabled.add(manual.label);
    const states = () => [...mac.jobs].map(([label, job]) => [label, job.state]).sort();
    const before = states();
    const move = await mac.move();
    expect(move).toEqual({
      moved: [web.label, api.label, manual.label, stopped.label],
      kept: [],
      previousBundle: { state: 'removed' },
      onReplaced: [],
    });
    expect(states()).toEqual(before);
    expect([...mac.disabled]).toEqual([manual.label]);
    for (const job of mac.jobs.values())
      expect(job.program).toBe(mac.current.executablePath);
    for (const { plist } of [api, web, stopped, manual]) {
      const xml = await readFile(plist, 'utf8');
      expect(xml).toContain(mac.current.executablePath);
      expect(xml).not.toContain(mac.previous.executablePath);
    }
    expect(await exists(mac.previous.bundlePath)).toBe(false);
    expect(mac.removed).toEqual([`-u ${mac.previous.bundlePath}`]);
    expect(describeBundleMove(move)).toContain(
      'removed StitchDevKit.app from ~/Applications',
    );
    /* Run again, there is nothing to do and no job is touched. */
    const calls = mac.calls.length;
    expect(await mac.move()).toEqual({
      moved: [],
      kept: [],
      previousBundle: { state: 'absent' },
      onReplaced: [],
    });
    expect(mac.calls.slice(calls).some((call) => /^boot|^kick/.test(call))).toBe(false);
  });

  test.each([
    ['not running', 'it is not running, last exit code 78'],
    /* What launchd says for ever of a program it cannot execute. */
    ['spawn scheduled', 'it is spawn scheduled, last exit code 78'],
    ['restarting', 'it started and ended again, last exit code unknown'],
  ] as const)(
    'are all put back when one of them is %s, and the previous app stays',
    async (outcome, reason) => {
      const mac = await account();
      const first = await mac.write('api');
      const second = await mac.write('web');
      const texts = await Promise.all(
        [first, second].map(({ plist }) => readFile(plist, 'utf8')),
      );
      mac.broken.set(second.label, outcome);
      await expect(mac.move()).rejects.toThrow(
        `launchd-job-move-failed: ${second.label} did not start through the launcher at its new place (${reason}); every job runs as it did before`,
      );
      for (const [index, { label, plist }] of [first, second].entries()) {
        expect(await readFile(plist, 'utf8')).toBe(texts[index] ?? '');
        expect(mac.jobs.get(label)).toMatchObject({
          program: mac.previous.executablePath,
          state: 'running',
        });
      }
      expect(await exists(mac.previous.bundlePath)).toBe(true);
    },
  );

  test('that launchd was already failing to start move without having to run', async () => {
    const mac = await account();
    const failing = await mac.write('failing');
    const job = mac.jobs.get(failing.label);
    if (!job) throw new Error('the job is not loaded');
    job.state = 'spawn scheduled';
    job.pid = null;
    mac.broken.set(failing.label, 'spawn scheduled');
    expect((await mac.move()).moved).toEqual([failing.label]);
  });

  test('that run from a bundle that was replaced are named, and none is restarted', async () => {
    const mac = await account();
    const old = await mac.write('old');
    const fresh = await mac.write('fresh');
    const unknown = await mac.write('unknown');
    await mac.move();
    await mkdir(mac.current.macOsPath, { recursive: true });
    await writeFile(mac.current.executablePath, 'launcher');
    const { ino } = await stat(mac.current.executablePath);
    const pidOf = ({ label }: { label: string }) => mac.jobs.get(label)?.pid ?? 0;
    /* The replaced file is another inode, though lsof still names a program for the process. */
    mac.files.set(
      pidOf(old),
      `p1\nftxt\ni${ino + 1}\nn/deleted/launcher\nftxt\ni7\nn/usr/lib/dyld\n`,
    );
    mac.files.set(pidOf(fresh), `ftxt\ni${ino}\nn/launcher\n`);
    const pids = () => [old, fresh, unknown].map(pidOf);
    const before = pids();
    const move = await mac.move();
    expect(move.onReplaced).toEqual([old.label]);
    expect(describeBundleMove(move)).toEqual([
      expect.stringContaining(`restart each when it suits its project: ${old.label}`),
    ]);
    expect(pids()).toEqual(before);
  });

  test('wait where they are for a project on an older DevKit and for a one-shot job', async () => {
    const mac = await account();
    const project = path.join(mac.home, 'project');
    const manifest = path.join(project, 'node_modules/stitchdevkit/package.json');
    await mkdir(path.dirname(manifest), { recursive: true });
    await writeFile(manifest, JSON.stringify({ version: '0.329.0' }));
    const older = await mac.write('older', { root: path.join(project, 'apps/api') });
    const migration = await mac.write('migrate', { stand: 'job' });
    const move = await mac.move();
    expect(move.moved).toEqual([]);
    expect(move.kept.map((job) => job.label)).toEqual([migration.label, older.label]);
    expect(move.kept[1]?.reason).toContain('uses stitchdevkit 0.329.0');
    expect(move.previousBundle).toEqual({
      state: 'in-use',
      by: [migration.label, older.label],
    });
    expect(await exists(mac.previous.bundlePath)).toBe(true);
    /* Control: a build of this version from the tree knows the place, and its job moves. */
    await writeFile(manifest, JSON.stringify({ version: '0.330.0-dev.0123456789ab' }));
    expect((await mac.move()).moved).toEqual([older.label]);
  });

  test('keep the previous app while launchd holds a job registered with it, whatever its plist says', async () => {
    const mac = await account();
    mac.jobs.set('com.stitchdevkit.node-update', {
      program: mac.previous.executablePath,
      plist: path.join(
        mac.home,
        'Library/LaunchAgents/com.stitchdevkit.node-update.plist',
      ),
      state: 'not running',
      pid: null,
    });
    expect((await mac.move()).previousBundle).toEqual({
      state: 'in-use',
      by: ['com.stitchdevkit.node-update'],
    });
  });
});

test('the bundle stands outside every folder whose apps a person is shown', () => {
  const paths = hostAppsPlatformPaths({
    platform: 'darwin',
    homeDirectory: '/Users/example-user',
    targetRoot: '/',
  });
  expect(paths.bundlePath).toBe(
    '/Users/example-user/.local/libexec/StitchDevKit Service.app',
  );
  expect(paths.previousBundleExecutable).toBe(
    '/Users/example-user/Applications/StitchDevKit.app/Contents/MacOS/stitchdevkit-launcher',
  );
});

test('the update job of an earlier node is known by the place it started the bundle from', () => {
  const at = (bundleExecutable: string | null, previousBundleExecutable: string | null) =>
    nodeUpdateLaunchAgentForms({
      binRoot: '/Users/example-user/.local/bin',
      homeDirectory: '/Users/example-user',
      launcher: '/Users/example-user/launchers/node-update',
      log: '/Users/example-user/logs/node-update.log',
      bundleExecutable,
      previousBundleExecutable,
    });
  const before = at('/previous/launcher', null).current;
  expect(at('/present/launcher', '/previous/launcher').moved).toEqual([before]);
  expect(at('/present/launcher', null).moved).toEqual([]);
});
