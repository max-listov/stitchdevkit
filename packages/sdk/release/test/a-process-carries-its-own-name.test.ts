import { beforeAll, describe, expect, test } from 'bun:test';
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  isProcessNamesDirectory,
  PROCESS_NAMES_PLACE,
  programNameOf,
} from '../../src/process-names.ts';
import { hostExecutableLookup } from '../src/dev-stand/executable.ts';
import { compileLauncherBinary } from '../src/host-apps/macos-bundle/launcher.ts';
import {
  runNamedEnvironment,
  runProcessName,
  sweepProcessNames,
  underRunName,
} from '../src/process/run-process-names.ts';
import { findUnnamedProcesses } from '../src/process/unnamed-processes.ts';
import { isBuildCommand } from '../src/run/outside-queue-builds.ts';
import { runtimeProgramPath } from '../src/runtime/driver/program-path.ts';

const shared = temporaryRoots({ lifetime: 'file' });
const tempRoot = temporaryRoots();
const BUN_FOLDER = path.dirname(process.execPath);
/** What a named program says of itself, and what the `bun` it starts by name says. */
const TREE = `console.log(process.execPath);
if (!process.argv[2]) Bun.spawnSync(['bun', import.meta.path, 'child'], { stdout: 'inherit' });
`;
let launcher = '';

beforeAll(async () => {
  launcher = path.join(await shared('process-names-launcher-'), 'stitchdevkit-launcher');
  await compileLauncherBinary({ outputPath: launcher, allowNonLaunchd: true });
});

/** A binary runtime the launcher can clone; what it holds stands for its version. */
async function fakeRuntime(folder: string, tool: 'bun' | 'node', version: string) {
  const file = path.join(folder, 'bin', tool);
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(path.join(folder, 'lib'), { recursive: true });
  await writeFile(path.join(folder, 'lib/version'), version);
  await writeFile(`${file}.new`, `\u007fELF ${version}`);
  await chmod(`${file}.new`, 0o755);
  await rename(`${file}.new`, file);
  return file;
}

const nameRuntimes = (directory: string, name: string, searched: string, cwd: string) =>
  runProcess([launcher, '--name-runtimes', directory, name], cwd, {
    environment: { PATH: searched },
  });

describe('a job of launchd on macOS', () => {
  const start = async (
    home: string,
    label: string,
    environment: Record<string, string> = {},
  ) => {
    const script = path.join(home, 'tree.ts');
    await writeFile(script, TREE);
    return runProcess([launcher, process.execPath, script], home, {
      environment: {
        HOME: home,
        PATH: `${BUN_FOLDER}:/usr/bin:/bin`,
        XPC_SERVICE_NAME: label,
        ...environment,
      },
    });
  };

  test('runs with all it starts under its label, and leaves the runtime untouched', async () => {
    const home = await tempRoot('process-names-');
    const before = await stat(process.execPath);
    const label = 'com.stitchdevkit.dev.api-live';
    const run = await start(home, label);
    const named = path.join(home, PROCESS_NAMES_PLACE, label, 'bun/api-live');
    expect(run.stdout.trim().split('\n'), run.stderr).toEqual([named, named]);
    expect(run.stderr).toBe('');
    const { ino, nlink, size, mtimeMs, ctimeMs } = before;
    expect(await stat(process.execPath)).toMatchObject({
      ino,
      nlink,
      size,
      mtimeMs,
      ctimeMs,
    });
    /* The next start finds the clone and does not make another. */
    const made = await stat(named);
    await start(home, label);
    expect((await stat(named)).ino).toBe(made.ino);
  });

  test('starts under a name longer than macOS shows, one that ends like a runtime, and a declared one', async () => {
    const home = await tempRoot('process-names-long-');
    const long = 'a-remote-sync-of-a-long-product-name-dev';
    const cases: [string, Record<string, string>, string][] = [
      [`com.stitchdevkit.dev.${long}`, {}, long],
      ['com.stitchdevkit.process.demo-node', {}, 'demo-node-bun'],
      [`com.stitchdevkit.dev.${long}`, { DEVKIT_PROCESS_NAME: 'sync-dev' }, 'sync-dev'],
    ];
    for (const [label, environment, name] of cases) {
      const run = await start(home, label, environment);
      expect(run.exitCode, run.stderr).toBe(0);
      expect(path.basename(run.stdout.trim().split('\n').at(-1) ?? '')).toBe(name);
    }
  });

  test('is started by the path of its named file, as Activity Monitor shows a long name by it', async () => {
    const home = await tempRoot('process-names-argv-');
    const label = 'com.stitchdevkit.dev.a-long-product-live';
    const script = path.join(home, 'argv.ts');
    await writeFile(
      script,
      `console.log(process.argv0);
if (!process.argv[2]) Bun.spawnSync([process.argv0, import.meta.path, 'child'], { stdout: 'inherit' });
`,
    );
    const run = await runProcess([launcher, process.execPath, script], home, {
      environment: { HOME: home, PATH: '/usr/bin:/bin', XPC_SERVICE_NAME: label },
    });
    const named = path.join(home, PROCESS_NAMES_PLACE, label, 'bun/a-long-product-live');
    expect(run.stdout.trim().split('\n'), run.stderr).toEqual([named, named]);
  });

  test('is left alone when it is no job of DevKit, and starts when it cannot be named', async () => {
    const home = await tempRoot('process-names-refused-');
    const foreign = await start(home, 'com.example.agent');
    expect(foreign.stdout.trim().split('\n')).toEqual([
      process.execPath,
      process.execPath,
    ]);
    await writeFile(path.join(home, '.local'), 'a file where the folder belongs');
    const run = await start(home, 'com.stitchdevkit.dev.api-live');
    expect(run.exitCode).toBe(0);
    expect(run.stdout.trim().split('\n')).toEqual([process.execPath, process.execPath]);
    expect(run.stderr).toContain('process not named: mkdir');
  });

  test('starts as the plain runtime when its named file cannot be run', async () => {
    const home = await tempRoot('process-names-unrunnable-');
    const label = 'com.stitchdevkit.dev.api-live';
    await start(home, label);
    const named = path.join(home, PROCESS_NAMES_PLACE, label, 'bun/api-live');
    /* Its size and time are right, so the launcher takes it for the clone it made. */
    await chmod(named, 0o644);
    expect(
      (await runProcess(['touch', '-r', process.execPath, named], home)).exitCode,
    ).toBe(0);
    const run = await runProcess(
      [launcher, process.execPath, '-p', 'process.execPath + " " + process.argv0'],
      home,
      {
        environment: { HOME: home, PATH: '/usr/bin:/bin', XPC_SERVICE_NAME: label },
      },
    );
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe(`${process.execPath} ${process.execPath}`);
    expect(run.stderr).toContain('process not named: start');
  });
});

describe('the named runtimes', () => {
  test('follow an upgrade of Bun and Node, and Node finds its library', async () => {
    const root = await tempRoot('process-names-upgrade-');
    const directory = path.join(root, PROCESS_NAMES_PLACE, 'run.demo');
    const searched = path.join(root, 'installed/bin');
    for (const version of ['one', 'second']) {
      await fakeRuntime(path.join(root, 'installed'), 'bun', version);
      await fakeRuntime(path.join(root, 'installed'), 'node', version);
      expect((await nameRuntimes(directory, 'demo', searched, root)).stderr).toBe('');
      for (const [link, file] of [
        ['bun', 'bun/demo'],
        ['bunx', 'bun/demo'],
        ['node', 'node/bin/demo-node'],
      ] as const) {
        expect(await readlink(path.join(directory, 'path', link))).toBe(`../${file}`);
        expect(await readFile(path.join(directory, 'path', link), 'utf8')).toContain(
          version,
        );
      }
      expect(await readFile(path.join(directory, 'node/lib/version'), 'utf8')).toBe(
        version,
      );
    }
    expect((await readdir(path.join(directory, 'bun'))).sort()).toEqual([
      'bun',
      'bunx',
      'demo',
    ]);
  });

  test('stand beside a file of their own name, where a program looks for them', async () => {
    const home = await tempRoot('process-names-beside-');
    const label = 'com.stitchdevkit.dev.api-live';
    const script = path.join(home, 'beside.ts');
    const tool = path.join(home, 'tool');
    await writeFile(tool, '#!/usr/bin/env bun\nconsole.log(process.execPath);\n');
    await chmod(tool, 0o755);
    /* What a program does that starts tools with the runtime it runs on itself. */
    await writeFile(
      script,
      `const PATH = require('node:path').dirname(process.execPath) + ':/usr/bin:/bin';
const run = Bun.spawnSync([process.argv[2]], { env: { PATH }, stdout: 'inherit', stderr: 'inherit' });
process.exit(run.exitCode);
`,
    );
    const started = () =>
      runProcess([launcher, process.execPath, script, tool], home, {
        environment: { HOME: home, PATH: '/usr/bin:/bin', XPC_SERVICE_NAME: label },
      });
    const named = path.join(home, PROCESS_NAMES_PLACE, label, 'bun/api-live');
    const run = await started();
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe(named);
    /* Control: without the file `bun` there the same tool does not start. */
    const alone = path.join(home, 'alone/api-live');
    await mkdir(path.dirname(alone));
    await copyFile(named, alone);
    const refused = await runProcess([alone, script, tool], home, {
      environment: { HOME: home, PATH: '/usr/bin:/bin' },
    });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('bun');
  });

  test('keep npm beside Node, and a name Node tools recognize, however long it is', async () => {
    const root = await tempRoot('process-names-node-');
    const node = await fakeRuntime(path.join(root, 'installed'), 'node', 'one');
    const bin = path.dirname(node);
    await writeFile(path.join(bin, 'npm'), '#!/bin/sh\nexit 0\n');
    await chmod(path.join(bin, 'npm'), 0o755);
    const cases = [
      ['demo', 'demo-node'],
      ['stitched-window-local-signed-1', 'stitched-window-local-sign-node'],
      ['a-remote-sync-of-a-long-1-name', 'a-remote-sync-of-a-long-1-node'],
      ['shop.example-build', 'shop-example-build-node'],
    ] as const;
    for (const [name, file] of cases) {
      const directory = path.join(root, PROCESS_NAMES_PLACE, `run.${name}`);
      expect((await nameRuntimes(directory, name, bin, root)).stderr).toBe('');
      expect(file.length).toBeLessThanOrEqual(31);
      expect((await readdir(path.join(directory, 'node/bin'))).sort()).toEqual(
        [file, 'node', 'npm'].sort(),
      );
      expect(await readlink(path.join(directory, 'node/bin/node'))).toBe(file);
      expect(await readlink(path.join(directory, 'path/node'))).toBe(
        `../node/bin/${file}`,
      );
    }
    /* npm that was removed with an upgrade leaves no link to nothing. */
    await rm(path.join(bin, 'npm'));
    const directory = path.join(root, PROCESS_NAMES_PLACE, 'run.demo');
    await nameRuntimes(directory, 'demo', bin, root);
    expect((await readdir(path.join(directory, 'node/bin'))).sort()).toEqual([
      'demo-node',
      'node',
    ]);
  });

  test('of an outer job never become the runtimes of an inner one', async () => {
    const root = await tempRoot('process-names-nested-');
    const installed = await fakeRuntime(path.join(root, 'installed'), 'bun', 'one');
    const owner = (name: string) => path.join(root, PROCESS_NAMES_PLACE, `run.${name}`);
    await nameRuntimes(owner('outer'), 'outer', path.dirname(installed), root);
    const inside = `${path.join(owner('outer'), 'path')}:${path.dirname(installed)}`;
    await writeFile(
      path.join(owner('outer'), 'bun/outer'),
      'changed under the outer name',
    );
    await nameRuntimes(owner('inner'), 'inner', inside, root);
    expect(await readFile(path.join(owner('inner'), 'path/bun'), 'utf8')).toContain(
      'ELF one',
    );
    /* What DevKit finds inside a named job is written into the definition of another one. */
    const { which, whichAll } = hostExecutableLookup({ pathEnv: inside });
    expect(which('bun')).toBe(installed);
    expect(whichAll?.('bun')).toEqual([installed]);
  });

  test('leave a script that stands for a runtime as it is', async () => {
    const root = await tempRoot('process-names-shim-');
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'node'), '#!/bin/sh\nexit 0\n');
    await chmod(path.join(bin, 'node'), 0o755);
    await symlink('/usr/bin/env', path.join(bin, 'bun'));
    const directory = path.join(root, PROCESS_NAMES_PLACE, 'run.demo');
    await nameRuntimes(directory, 'demo', bin, root);
    expect(await readdir(path.join(directory, 'path'))).toEqual([]);
  });

  test('are removed once their job is gone, the run is a day old, and nothing runs under them', async () => {
    const home = await tempRoot('process-names-sweep-');
    const agentsDirectory = path.join(home, 'agents');
    await mkdir(agentsDirectory);
    const bin = path.dirname(
      await fakeRuntime(path.join(home, 'installed'), 'bun', 'one'),
    );
    const place = path.join(home, PROCESS_NAMES_PLACE);
    const job = (name: string) => `com.stitchdevkit.dev.${name}`;
    const running = 'a-job-with-a-long-name';
    for (const name of ['kept', 'gone', running])
      await nameRuntimes(path.join(place, job(name)), name, bin, home);
    await writeFile(path.join(agentsDirectory, `${job('kept')}.plist`), '');
    for (const name of ['fresh', 'old'])
      await nameRuntimes(path.join(place, `run.${name}`), name, bin, home);
    const past = new Date(Date.now() - 25 * 60 * 60_000);
    await utimes(path.join(place, 'run.old'), past, past);
    const sweep = (names: string) =>
      sweepProcessNames({ home, agentsDirectory, listNames: async () => names });
    expect((await sweep(`launchd\n${running.slice(0, 16)}\n`)).sort()).toEqual([
      job('gone'),
      'run.old',
    ]);
    expect((await readdir(place)).sort()).toEqual([
      job(running),
      job('kept'),
      'run.fresh',
    ]);
    /* A program that runs as plain `bun` runs under none of these names. */
    expect(await sweep('launchd\nbun\nnode\n')).toEqual([job(running)]);
  });
});

describe('a command of devkit run', () => {
  test('is named after its project and label on macOS and is unchanged elsewhere', async () => {
    const home = await tempRoot('process-names-run-');
    const environment = { PATH: `${BUN_FOLDER}:/usr/bin:/bin`, HOME: home };
    const asked = {
      label: 'Unit tests',
      projectId: 'demo',
      environment,
      report: (line: string) => {
        throw new Error(line);
      },
    };
    const host = { home, launcher };
    expect(
      await runNamedEnvironment({ ...asked, host: { ...host, platform: 'linux' } }),
    ).toBe(environment);
    const absent = {
      platform: 'darwin' as const,
      home,
      launcher: path.join(home, 'absent'),
    };
    expect(await runNamedEnvironment({ ...asked, host: absent })).toBe(environment);
    const named = await runNamedEnvironment({
      ...asked,
      host: { ...host, platform: 'darwin' },
    });
    const links = named.PATH?.split(':')[0] ?? '';
    expect(isProcessNamesDirectory(links)).toBe(true);
    const command = underRunName([process.execPath, '-p', 'process.execPath'], {
      declared: { PATH: named.PATH ?? '' },
    });
    expect(command[0]).toBe(path.resolve(links, '../bun/demo-unit-tests'));
    const run = await runProcess([...command], home, {
      environment: { PATH: named.PATH ?? '' },
    });
    expect(path.basename(run.stdout.trim())).toBe('demo-unit-tests');
    expect(underRunName(['/bin/ls'], { declared: { PATH: named.PATH ?? '' } })).toEqual([
      '/bin/ls',
    ]);
  });

  test('says its project once and stays a word macOS shows whole', () => {
    expect(runProcessName('demo-check', 'demo')).toBe('demo-check');
    expect(runProcessName('Проверка', null)).toBe('run');
    const whole = 'x'.repeat(31);
    expect(runProcessName(whole, null)).toBe(whole);
    /* Two long labels that differ only in their end are two names, and `-node` fits after each. */
    const [first, second] = ['1', '2'].map((end) =>
      runProcessName(`probe-with-a-rather-long-label-${end}`, 'demo'),
    );
    expect(first).toMatch(/^demo-probe-with-a-rat-[0-9a-f]{4}$/);
    expect(second).toMatch(/^demo-probe-with-a-rat-[0-9a-f]{4}$/);
    expect(first).not.toBe(second);
  });
});

describe('a named runtime is still recognized', () => {
  const place = `/Users/example-user/${PROCESS_NAMES_PLACE}/com.stitchdevkit.dev.api-live`;

  test('as Bun by the queue watch and as an interpreter by the program path', () => {
    for (const bun of [`${place}/bun/api-live`, `${place}/path/bun`]) {
      expect(isBuildCommand(`${bun} test --isolate`)).toBe(true);
      expect(isBuildCommand(`${bun} run server.ts`)).toBe(false);
      expect(runtimeProgramPath(bun, [bun, 'run', '/app/server.ts'])).toBe(
        '/app/server.ts',
      );
    }
    expect(programNameOf(`${place}/bun/bunx`)).toBe('bun');
    expect(programNameOf(`${place}/node/bin/npm`)).toBe('npm');
    const node = `${place}/node/bin/api-live-node`;
    expect(runtimeProgramPath(node, [node, '/app/server.js'])).toBe('/app/server.js');
    /* Control: the same name elsewhere is a program of its own. */
    expect(isBuildCommand('/opt/api-live test --isolate')).toBe(false);
  });

  test('and one that kept the bare name is reported with its job and the reason', async () => {
    const programs = [
      '10 1 stitchdevkit-lau',
      '11 10 api-live',
      '12 11 bun',
      '13 12 node',
      '14 11 zsh',
      '15 14 node',
      '20 1 stitchdevkit-lau',
      '21 20 bun',
      '30 1 bun',
      '40 1 stitchdevkit-lau',
      '41 40 a-long-product-n',
      '42 41 a-long-product-n',
      '43 41 a-long-product-n',
      '44 41 a-long-product-n',
      '50 1 stitchdevkit-lau',
      '51 50 a-long-product-n',
    ].join('\n');
    const commands = [
      '10 /Apps/launcher bun run dev',
      '11 bun run dev',
      '12 /opt/bun/bin/bun child.ts',
      '13 node vite',
      '14 zsh -lc node x.js',
      '15 node x.js',
      '20 /Apps/launcher bun old.ts',
      '21 bun old.ts',
      '30 bun of-somebody-else.ts',
      '40 /Apps/launcher /opt/bun/bin/bun run dev',
      '41 /names/a-long-product-name/bun/a-long-product-name run dev',
      '42 bun by-name.ts',
      '43 /names/a-long-product-name/path/bun by-the-path-of-the-link.ts',
      '44 /names/a-long-product-name/bun/a-long-product-name by-exec-path.ts',
      '50 /Apps/launcher /opt/bun/bin/bun run dev',
      '51 /opt/bun/bin/bun run dev',
    ].join('\n');
    const found = await findUnnamedProcesses({
      platform: 'darwin',
      jobs: async () =>
        '10\t0\tcom.stitchdevkit.dev.api-live\n40\t0\tcom.stitchdevkit.dev.a-long-product-name\n50\t0\tcom.stitchdevkit.dev.a-long-product-name-old\n20\t0\tcom.stitchdevkit.process.old\n30\t0\tcom.example.agent\n-\t0\tcom.stitchdevkit.dev.stopped\n',
      columns: async (columns) => (columns.includes('ucomm') ? programs : commands),
    });
    expect(found?.jobs).toBe(4);
    expect(
      found?.processes.map(({ pid, reason, below }) => [pid, reason, below]),
    ).toEqual([
      [12, 'full-path', 1],
      [15, 'path-reset', 0],
      /* The kernel has the long name of these two, and Activity Monitor shows `bun`. */
      [43, 'full-path', 0],
      [51, 'started-before-naming', 0],
      [21, 'started-before-naming', 0],
    ]);
    expect(await findUnnamedProcesses({ platform: 'linux' })).toBeNull();
  });
});
