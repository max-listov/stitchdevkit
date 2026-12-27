import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import {
  type ProductInstallerDeclaration,
  renderProductInstaller,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import {
  commonRelease,
  demoArchiveInstaller,
  demoInstaller,
  HERE,
  packArchive,
  writePrograms,
} from './fixtures/installable-common.ts';
import { demoPrivateKey, demoProduct } from './fixtures/installable-demo.ts';
import { installerMachine, SYSTEM_PATH } from './fixtures/installer-machine.ts';

const roots = temporaryRoots();
const OTHER = demoInstaller.systems.find((system) => system !== HERE) ?? '';

/** The programs of this machine with an openssl that knows no Ed25519. */
async function pathWithoutEd25519(): Promise<string> {
  const programs = await roots('installer-perl-');
  await writeFileExactMode(path.join(programs, 'openssl'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
  return `${programs}:${SYSTEM_PATH}`;
}

const KINDS = [
  { kind: 'one program', declaration: demoInstaller },
  { kind: 'an archive', declaration: demoArchiveInstaller },
];

describe.each(KINDS)('install.sh of $kind', ({ declaration }) => {
  test('the service follows the command, and a version that does not start gives way to the previous one', async () => {
    const { root, install, read, file, command, run } = await installerMachine();
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', declaration),
    ]);
    expect(await install(one)).toMatchObject({
      exitCode: 0,
      report:
        '{"tool":"demo-tool","action":"installed","fromVersion":null,"toVersion":"1.0.0"}',
    });
    expect(await read('service')).toBe('1.0.0');

    /* The 2 of a command is no 2 of the installer: there it means that the installer refused. */
    for (const { code, why } of [
      { code: '4', why: ' The port is taken.' },
      { code: '2', why: ' The port is taken.' },
      { code: '5', why: ' The port is taken.' },
      { code: '6', why: '' },
    ]) {
      await writeFile(file('refuses-1.1.0'), code);
      expect(await install(two), code).toMatchObject({
        exitCode: 1,
        stdout: '',
        reason: `Demo Tool 1.1.0 does not start.${why} Version 1.0.0 is back and runs.`,
      });
    }
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
    expect(await read('service')).toBe('1.0.0');

    await rm(file('refuses-1.1.0'));
    await writeFile(file('says-1.1.0'), 'The app is still the previous one.\n');
    expect(await install(two)).toMatchObject({
      exitCode: 0,
      stdout: expect.stringMatching(/^\{[^\n]*\}$/),
      stderr: expect.stringContaining('The app is still the previous one.'),
    });
    expect(await read('service')).toBe('1.1.0');
  });

  test('a returned version that knows no settle starts its service in its own way', async () => {
    const { root, install, run, read, file, command } = await installerMachine();
    const settleEarlier = ['service', 'start'];
    const [one, two, silent] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', { ...declaration, settleEarlier }),
      commonRelease(path.join(root, 'silent'), '1.1.0', declaration),
    ]);
    await install(one);
    const before = await lstat(command);
    const unknown = 'no command settle';
    await writeFile(file('says-1.0.0'), `${unknown}\n`);
    await writeFile(file('refuses-1.0.0'), '1');
    await writeFile(file('refuses-1.1.0'), '4');
    /* This version has answered `settle` before, so its refusal is an answer and no older way is tried. */
    await rm(file('calls'));
    expect((await install(two)).reason).toEndWith(
      'but it did not confirm that its service runs.',
    );
    expect(await read('calls')).toBe('settle 1.1.0\nsettle 1.0.0');
    /* From here on it is a version from before the common installer, which nobody has asked. */
    await rm(file('.local/share/demo-tool/program/settles'));
    await rm(file('service'));
    expect(await install(silent)).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining(unknown),
      reason:
        'Demo Tool 1.1.0 does not start. The port is taken. Version 1.0.0 is back, but it did not confirm that its service runs.',
    });
    /* What the version says about an argument it does not know is shown only when its own way fails too. */
    await writeFile(file('lost-1.0.0'), '');
    const lost = await install(two);
    expect(lost.reason).toEndWith('but it did not confirm that its service runs.');
    expect(lost.stderr).toContain(unknown);
    expect(lost.stderr).toContain('The service is lost.');
    await rm(file('lost-1.0.0'));
    const returned = await install(two);
    expect(returned).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.1.0 does not start. The port is taken. Version 1.0.0 is back and runs.',
    });
    expect(returned.stderr).not.toContain(unknown);
    expect(await read('service')).toBe('1.0.0');
    /* The same file and not a copy: a service holds other names of it. */
    expect((await lstat(command)).ino).toBe(before.ino);
    /* `--previous` returns to it in the same way. */
    await rm(file('refuses-1.1.0'));
    expect(await install(two)).toMatchObject({ exitCode: 0 });
    const kept = file('.local/share/demo-tool/program/install.sh');
    expect(await run([kept, '--previous'])).toMatchObject({ exitCode: 0 });
    expect(await read('service')).toBe('1.0.0');
  });

  test('installs for the account of a service: no terminal, the root folder and a bare environment', async () => {
    const { root, home, read, file } = await installerMachine();
    for (const version of ['1.0.0', '1.1.0']) {
      const release = await commonRelease(path.join(root, version), version, declaration);
      const { exitCode, stderr } = await runProcess(
        ['/bin/sh', path.join(release, 'install.sh'), '--from', release],
        '/',
        { environment: { HOME: home, USER: 'demo', PATH: '/usr/bin:/bin' } },
      );
      expect(exitCode, stderr).toBe(0);
      expect(await read('service')).toBe(version);
    }
    /* Nobody is there to answer, so the questions are named and not asked. */
    expect(await Bun.file(file('calls')).text()).toBe('settle 1.0.0\nsettle 1.1.0\n');
  });

  test('with nothing to return the new version stays, and the reason says so', async () => {
    const { root, install, run, file, command } = await installerMachine();
    await writeFile(file('refuses-1.0.0'), '4');
    const release = await commonRelease(path.join(root, 'one'), '1.0.0', declaration);
    expect(await install(release)).toMatchObject({
      exitCode: 1,
      reason: 'Demo Tool 1.0.0 is installed, but it does not start. The port is taken.',
    });
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
  });

  test('what somebody keeps in the place of the command stays theirs, and the refusal says where it is', async () => {
    const { root, install, run, file, command } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0', declaration);
    await mkdir(path.dirname(command), { recursive: true });
    const elsewhere = file('scripts/mine.sh');
    await mkdir(path.dirname(elsewhere));
    const script = (says: string) => `#!/bin/sh\n${says}\n`;
    await writeFileExactMode(elsewhere, script('echo mine'), { mode: 0o755 });
    const own: [string, () => Promise<void>][] = [
      ...['echo mine', 'exit 1', 'echo other tool 2.43.0'].map(
        (says): [string, () => Promise<void>] => [
          `a script: ${says}`,
          async () => await writeFileExactMode(command, script(says), { mode: 0o755 }),
        ],
      ),
      ['a note', async () => await writeFileExactMode(command, 'text', { mode: 0o644 })],
      ['a link', async () => await symlink(elsewhere, command)],
      ['a link to nothing', async () => await symlink(file('gone'), command)],
      ['a folder', async () => void (await mkdir(command))],
    ];
    const state = async () => {
      const found = await lstat(command);
      if (found.isSymbolicLink()) return await readlink(command);
      return found.isFile() ? await readFile(command, 'utf8') : await readdir(command);
    };
    for (const [what, put] of own) {
      await put();
      const before = await state();
      expect(await install(release), what).toMatchObject({
        exitCode: 2,
        reason: `${command} is not a command of Demo Tool: this installer did not put it there, and it does not answer --version as Demo Tool. Nothing was changed. Move it away and run the same command again: mv '${command}' '${command}.mine'`,
      });
      expect(await state(), what).toEqual(before);
      expect(await Bun.file(file('.local/share/demo-tool')).exists(), what).toBe(false);
      /* The advice is a command, and it has to work as it stands. */
      expect((await run(['-c', `mv '${command}' '${command}.mine'`])).exitCode).toBe(0);
      await rm(`${command}.mine`, { recursive: true });
    }
    expect(await install(release)).toMatchObject({ exitCode: 0 });
  });

  test('a command of its own that no longer starts is replaced, and one of an earlier installation too', async () => {
    const { root, install, run, file, command } = await installerMachine();
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', declaration),
    ]);
    const answers = [
      '1.0.0',
      'Demo Tool 1.0.0',
      'demo-tool version 1.0.0 (build 7, 2.0.0)',
    ];
    for (const answer of answers) {
      await mkdir(path.dirname(command), { recursive: true });
      const earlier = file('earlier.sh');
      await writeFileExactMode(earlier, `#!/bin/sh\necho '${answer}'\n`, { mode: 0o755 });
      await symlink(earlier, command);
      expect(await install(two), answer).toMatchObject({
        exitCode: 0,
        report: expect.stringContaining('"action":"updated","fromVersion":"1.0.0"'),
      });
      await rm(command);
      await rm(file('.local/share/demo-tool'), { recursive: true });
    }

    /* A computer the program does not start on any more: the installer knows its own file. */
    await install(one);
    await chmod(command, 0o644);
    expect(await install(two)).toMatchObject({
      exitCode: 0,
      report: expect.stringContaining('"action":"installed","fromVersion":null'),
    });
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.1.0');
  });

  test('the version before this one returns without a network, and once more goes forward', async () => {
    const { root, file, install, run, read, command } = await installerMachine();
    const kept = file('.local/share/demo-tool/program/install.sh');
    const back = () => run([kept, '--previous', '--json']);
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', declaration),
    ]);
    await install(one);
    expect(await back()).toMatchObject({
      exitCode: 2,
      reason: 'No previous version of Demo Tool is kept here. Nothing was changed.',
    });
    await install(two);
    await rm(path.join(root, 'one'), { recursive: true });
    await rm(path.join(root, 'two'), { recursive: true });

    /* One that no longer starts leaves the present one, and is still there for the next try. */
    await writeFile(file('refuses-1.0.0'), '2');
    expect(await back()).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.0.0 does not start. The port is taken. Version 1.1.0 is back and runs.',
    });
    await rm(file('refuses-1.0.0'));

    for (const [from, to] of [
      ['1.1.0', '1.0.0'],
      ['1.0.0', '1.1.0'],
    ]) {
      expect(await back()).toMatchObject({
        exitCode: 0,
        report: `{"tool":"demo-tool","action":"returned","fromVersion":"${from}","toVersion":"${to}"}`,
      });
      expect((await run([command, '--version'])).stdout).toBe(`demo-tool ${to}`);
      expect(await read('service')).toBe(`${to}`);
    }
    /* Beside the data of the product lies one folder, so its removal needs one name. */
    const data = file('.local/share/demo-tool');
    expect(await readdir(data)).toEqual(['program']);
    /* The product may keep keys there, so a folder the installer had to make is for its owner alone. */
    expect((await lstat(data)).mode & 0o777).toBe(0o700);
    await chmod(data, 0o750);
    await rm(path.join(data, 'program'), { recursive: true });
    const three = await commonRelease(path.join(root, 'three'), '1.2.0', declaration);
    expect(await install(three)).toMatchObject({ exitCode: 0 });
    expect((await lstat(data)).mode & 0o777).toBe(0o750);
    expect(await run([kept, '--previous', '--version', '1.0.0'])).toMatchObject({
      exitCode: 1,
      reason: expect.stringContaining('without --from and --version'),
    });
  });

  test('a repeat ends what a killed run left, and says so once', async () => {
    const { root, file, install, home, read, run, command } = await installerMachine();
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', declaration),
    ]);
    await install(one);
    await writeFile(file('waits-1.1.0'), '');
    await runProcess(
      [
        '/bin/sh',
        '-c',
        '/bin/sh "$1" --json --from "$2" & child=$!; until [ -e "$HOME/waiting" ]; do sleep 0.05; done; kill -KILL $child; wait $child; rm "$HOME/waits-1.1.0"',
        'sh',
        path.join(two, 'install.sh'),
        two,
      ],
      home,
      { environment: { PATH: SYSTEM_PATH, HOME: home, TMPDIR: root } },
    );
    expect(await install(two)).toMatchObject({
      exitCode: 0,
      report:
        '{"tool":"demo-tool","action":"updated","fromVersion":"1.0.0","toVersion":"1.1.0"}',
      stderr: expect.stringContaining('was installed by a run that was interrupted'),
    });
    expect(await read('service')).toBe('1.1.0');
    expect((await install(two)).report).toContain('"noop"');
    /* The version the killed run replaced is still there to return. */
    const kept = file('.local/share/demo-tool/program/install.sh');
    expect(await run([kept, '--previous'])).toMatchObject({ exitCode: 0 });
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
  });

  test('a signal waits until the service has the version of the command', async () => {
    const { root, home, install, read, file } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0', declaration);
    await writeFile(file('waits-1.0.0'), '');
    const { exitCode } = await runProcess(
      [
        '/bin/sh',
        '-c',
        '/bin/sh "$1" --json --from "$2" & child=$!; until [ -e "$HOME/waiting" ]; do sleep 0.05; done; kill -TERM $child; rm "$HOME/waits-1.0.0"; wait $child',
        'sh',
        path.join(release, 'install.sh'),
        release,
      ],
      home,
      { environment: { PATH: SYSTEM_PATH, HOME: home, TMPDIR: root } },
    );
    expect(exitCode).toBe(0);
    expect(await read('service')).toBe('1.0.0');
    expect((await install(release)).report).toContain('"noop"');
  });
});

describe('install.sh of an archive', () => {
  const VERSIONS = '.local/share/demo-tool/program/versions';
  const release = (root: string, version: string) =>
    commonRelease(path.join(root, version), version, demoArchiveInstaller);
  const kept = async (home: string) =>
    (await readdir(path.join(home, VERSIONS)))
      .map((name) => name.replace(/\.[^.]+$/, ''))
      .toSorted();

  test('every path stays, and a version goes a week after it was replaced', async () => {
    const { root, file, install, run } = await installerMachine();
    const home = '.local/share/demo-tool/program';
    const age = (name: string) =>
      run(['-c', 'touch -t 202001010000 "$HOME"/$1', 'sh', `${VERSIONS}/${name}.*`]);
    for (const [version, before, folders] of [
      ['1.0.0', [], ['1.0.0']],
      ['1.1.0', [], ['1.0.0', '1.1.0']],
      /* Installed long ago and replaced just now: a process of it may still run. */
      ['1.2.0', ['1.1.0'], ['1.0.0', '1.1.0', '1.2.0']],
      ['1.3.0', ['1.0.0', '1.1.0', '1.2.0'], ['1.2.0', '1.3.0']],
    ] as const) {
      for (const name of before) await age(name);
      expect(await install(await release(root, version))).toMatchObject({ exitCode: 0 });
      expect(await kept(file('.'))).toEqual([...folders]);
      expect(await readlink(file('.local/bin/demo-tool'))).toBe(
        file(`${home}/current/bin/demo-tool`),
      );
      expect(await readlink(file(`${home}/current`))).toStartWith(`versions/${version}.`);
      expect(await readFile(file(`${home}/current/version`), 'utf8')).toBe(version);
    }
    await writeFile(file('refuses-1.4.0'), '4');
    expect((await install(await release(root, '1.4.0'))).exitCode).toBe(1);
    expect(await kept(file('.'))).toEqual(['1.2.0', '1.3.0']);
    expect(await readFile(file(`${home}/current/version`), 'utf8')).toBe('1.3.0');
  });

  const build = (number: number) => `1.1.0-dev.${number}`;

  test('of many builds of a tree the last two stay, and a replaced release keeps its week', async () => {
    const { root, file, install, run, command } = await installerMachine();
    for (const [version, folders] of [
      ['1.0.0', ['1.0.0']],
      [build(1), ['1.0.0', build(1)]],
      [build(2), ['1.0.0', build(1), build(2)]],
      [build(3), ['1.0.0', build(2), build(3)]],
      [build(4), ['1.0.0', build(3), build(4)]],
    ] as const) {
      expect(await install(await release(root, version))).toMatchObject({ exitCode: 0 });
      expect(await kept(file('.'))).toEqual([...folders]);
    }
    const script = file('.local/share/demo-tool/program/install.sh');
    expect(await run([script, '--previous'])).toMatchObject({ exitCode: 0 });
    expect((await run([command, '--version'])).stdout).toBe(`demo-tool ${build(3)}`);
    expect(await kept(file('.'))).toEqual(['1.0.0', build(3), build(4)]);
  });

  test('a build stays while a process runs from it, and goes with the next installation after that', async () => {
    const { root, file, install } = await installerMachine();
    await install(await release(root, build(1)));
    const folder = path.join(
      file(VERSIONS),
      (await readdir(file(VERSIONS))).find((name) => name.startsWith(build(1))) ?? '',
    );
    /* A program of its own that has read everything it needs: only the kernel knows where it came from. */
    const program = path.join(folder, 'bin/helper');
    await copyFile(process.execPath, program);
    const running = spawnUnderTest(
      [program, '-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
      { cwd: root, stdout: 'pipe', stderr: 'ignore' },
    );
    try {
      const reader = running.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('ready\n');
      reader.releaseLock();
      await install(await release(root, build(2)));
      await install(await release(root, build(3)));
      expect(await kept(file('.'))).toEqual([1, 2, 3].map(build));
    } finally {
      await stopProcessGroup(running);
    }
    await running.exited;
    await install(await release(root, build(4)));
    expect(await kept(file('.'))).toEqual([3, 4].map(build));
  }, 60_000);

  test('a build keeps its week when nobody can say what the processes hold', async () => {
    const programs = await roots('installer-blind-');
    for (const name of ['ls', 'lsof'])
      await writeFileExactMode(path.join(programs, name), '#!/bin/sh\nexit 1\n', {
        mode: 0o755,
      });
    const { root, file, install } = await installerMachine({
      PATH: `${programs}:${SYSTEM_PATH}`,
    });
    for (const number of [1, 2, 3, 4])
      expect(await install(await release(root, build(number)))).toMatchObject({
        exitCode: 0,
      });
    expect(await kept(file('.'))).toEqual([1, 2, 3, 4].map(build));
  });

  test('a build keeps its week when another account runs a program of that name', async () => {
    const programs = await roots('installer-others-');
    const stub = async (name: string, says: string) =>
      await writeFileExactMode(path.join(programs, name), `#!/bin/sh\n${says}\n`, {
        mode: 0o755,
      });
    /* The rule is for an account that does not see everything, and a runner may be root. */
    await stub('id', 'echo 1000');
    await stub('ps', 'echo "    0 /opt/elsewhere/demo-tool"');
    const { root, file, install } = await installerMachine({
      PATH: `${programs}:${SYSTEM_PATH}`,
    });
    for (const number of [1, 2, 3]) await install(await release(root, build(number)));
    expect(await kept(file('.'))).toEqual([1, 2, 3].map(build));
    await stub('ps', 'echo "    0 /opt/elsewhere/other-tool"; echo " 1000 demo-tool"');
    await install(await release(root, build(4)));
    expect(await kept(file('.'))).toEqual([3, 4].map(build));
  });

  test('a product that was one program becomes an archive, and returns when that fails', async () => {
    const { root, file, install, run, command } = await installerMachine();
    await install(await commonRelease(path.join(root, 'one'), '1.0.0'));
    const two = await release(root, '1.1.0');
    await writeFile(file('refuses-1.1.0'), '4');
    expect((await install(two)).reason).toEndWith('Version 1.0.0 is back and runs.');
    expect((await lstat(command)).isSymbolicLink()).toBe(false);
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
    expect(await kept(file('.'))).toEqual([]);
    await rm(file('refuses-1.1.0'));
    expect((await install(two)).exitCode).toBe(0);
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.1.0');
  });

  /* A product that comes to this installer has the command of its earlier one, whatever that was. */
  test.each([
    ['a file', null],
    ['a link', (home: string) => path.join(home, 'old-app/demo-tool')],
    ['a relative link', () => '../../old-app/demo-tool'],
  ])('a command that was %s before the first archive returns', async (_, link) => {
    const { root, home, file, install, run, read, command } = await installerMachine();
    const settleEarlier = ['service', 'start'];
    const program = file('old-app/demo-tool');
    await writePrograms(path.join(root, 'old'), '1.0.0', [HERE]);
    await mkdir(path.dirname(program), { recursive: true });
    await copyFile(path.join(root, 'old', `demo-tool-${HERE}`), program);
    await mkdir(path.dirname(command), { recursive: true });
    if (link === null)
      /* A script that looks for its program from its own folder. */
      await writeFileExactMode(
        command,
        '#!/bin/sh\nexec "$(dirname "$0")/../../old-app/demo-tool" "$@"\n',
        { mode: 0o755 },
      );
    else await symlink(link(home), command);
    const before = await lstat(command);
    /* It is from before the common installer: it knows no settle. */
    await writeFile(file('refuses-1.0.0'), '1');
    const two = await commonRelease(path.join(root, 'two'), '1.1.0', {
      ...demoArchiveInstaller,
      settleEarlier,
    });
    const back = () =>
      run([file('.local/share/demo-tool/program/install.sh'), '--previous', '--json']);
    const answered = async () => (await run([command, '--version'])).stdout;

    expect(await install(two)).toMatchObject({ exitCode: 0 });
    expect(await answered()).toBe('demo-tool 1.1.0');
    for (const version of ['1.0.0', '1.1.0', '1.0.0']) {
      expect(await back()).toMatchObject({ exitCode: 0 });
      expect(await answered()).toBe(`demo-tool ${version}`);
      expect(await read('service')).toBe(version);
    }
    const now = await lstat(command);
    expect(now.isSymbolicLink()).toBe(before.isSymbolicLink());
    if (link === null) expect(now.ino).toBe(before.ino);
    else
      expect(path.resolve(path.dirname(command), await readlink(command))).toBe(program);

    /* A release that takes the earlier program away leaves nothing to return to, and that is said. */
    expect(await back()).toMatchObject({ exitCode: 0 });
    await rm(path.dirname(program), { recursive: true });
    expect(await back()).toMatchObject({
      exitCode: 1,
      reason:
        'The previous version of Demo Tool does not start on this computer. Nothing was changed.',
    });
    expect(await answered()).toBe('demo-tool 1.1.0');
    expect((await readdir(path.dirname(command))).toSorted()).toEqual(['demo-tool']);
  });

  test('a return that was killed is finished by the next one, in the way of the earlier version', async () => {
    const { root, file, install, run, read, command } = await installerMachine();
    const declaration = { ...demoArchiveInstaller, settleEarlier: ['service', 'start'] };
    await writePrograms(path.join(root, 'old'), '1.0.0', [HERE]);
    await mkdir(path.dirname(command), { recursive: true });
    await copyFile(path.join(root, 'old', `demo-tool-${HERE}`), command);
    await writeFile(file('refuses-1.0.0'), '1');
    await install(await commonRelease(path.join(root, 'two'), '1.1.0', declaration));
    const program = file('.local/share/demo-tool/program');
    const back = () => run([path.join(program, 'install.sh'), '--previous', '--json']);
    await writeFile(file('waits-1.0.0'), '');
    await run([
      '-c',
      '"$0" "$1" --previous & while [ ! -e "$HOME/waiting" ]; do sleep 0.05; done; kill -9 $!; wait $!',
      '/bin/sh',
      path.join(program, 'install.sh'),
    ]);
    await rm(file('waits-1.0.0'));
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
    expect(await read('service')).toBe('1.1.0');
    expect(await back()).toMatchObject({
      exitCode: 0,
      report:
        '{"tool":"demo-tool","action":"returned","fromVersion":"1.1.0","toVersion":"1.0.0"}',
    });
    expect(await read('service')).toBe('1.0.0');
    expect(await back()).toMatchObject({ exitCode: 0 });
    expect(await read('service')).toBe('1.1.0');
  });

  test('a version returns after its program got another path inside the archive', async () => {
    const { root, file, install, run, command } = await installerMachine();
    await install(await release(root, '1.0.0'));
    const moved = path.join(root, 'moved');
    await commonRelease(moved, '1.1.0', demoArchiveInstaller);
    const name = `demo-tool-1.1.0-${HERE}.tar.gz`;
    const tree = path.join(root, 'tree');
    await mkdir(tree);
    await run([
      '-c',
      'tar -xzf "$1" -C "$2" && mv "$2/bin" "$2/programs"',
      'sh',
      path.join(moved, name),
      tree,
    ]);
    await packArchive(path.join(moved, name), tree, ['programs', 'version']);
    for (const old of ['install.sh', 'manifest.json', 'SHA256SUMS', 'SHA256SUMS.sig'])
      await rm(path.join(moved, old));
    for (const system of demoArchiveInstaller.systems)
      if (system !== HERE)
        await copyFile(
          path.join(moved, name),
          path.join(moved, `demo-tool-1.1.0-${system}.tar.gz`),
        );
    await sealInstallableRelease({
      folder: moved,
      installer: { ...demoArchiveInstaller, entry: 'programs/demo-tool' },
      release: {
        version: '1.1.0',
        assets: [
          { name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' },
        ],
      },
      privateKeys: [demoPrivateKey],
    });
    expect(await install(moved)).toMatchObject({ exitCode: 0 });
    for (const [version, inside] of [
      ['1.0.0', 'bin'],
      ['1.1.0', 'programs'],
    ]) {
      expect(
        await run([file('.local/share/demo-tool/program/install.sh'), '--previous']),
      ).toMatchObject({ exitCode: 0 });
      expect((await run([command, '--version'])).stdout).toBe(`demo-tool ${version}`);
      expect(await readlink(command)).toEndWith(`/current/${inside}/demo-tool`);
    }
  });

  test('a home folder with another name does not lose the version that runs', async () => {
    const { root, file, install, run, command } = await installerMachine();
    await install(await release(root, '1.0.0'));
    const other = path.join(root, 'other-name');
    await symlink(file('.'), other);
    const two = await release(root, '1.1.0');
    await writeFile(file('refuses-1.1.0'), '4');
    const script = path.join(two, 'install.sh');
    await run([
      '-c',
      'HOME="$1" exec /bin/sh "$2" --from "$3"',
      'sh',
      other,
      script,
      two,
    ]);
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.0.0');
    await rm(file('refuses-1.1.0'));
    await run([
      '-c',
      'HOME="$1" exec /bin/sh "$2" --from "$3"',
      'sh',
      other,
      script,
      two,
    ]);
    expect((await run([command, '--version'])).stdout).toBe('demo-tool 1.1.0');
    expect(await kept(file('.'))).toEqual(['1.0.0', '1.1.0']);
  });

  test.each([
    ['has a file outside its folder', '../outside'],
    ['has no program bin/demo-tool', 'inside'],
    ['is not an archive that this installer can read', null],
  ])('an archive that %s changes nothing', async (reason, content) => {
    const { root, file, install, command } = await installerMachine();
    const folder = path.join(root, 'one');
    const name = `demo-tool-1.0.0-${HERE}.tar.gz`;
    await mkdir(path.join(root, 'tree/inside'), { recursive: true });
    await writeFile(path.join(root, 'tree/outside'), '');
    await commonRelease(folder, '1.0.0', demoArchiveInstaller);
    if (content === null) await writeFile(path.join(folder, name), 'text');
    else if (content === 'inside')
      await packArchive(path.join(folder, name), path.join(root, 'tree'), ['inside']);
    else
      await packArchive(path.join(folder, name), path.join(root, 'tree/inside'), [
        '-P',
        content,
      ]);
    for (const old of ['install.sh', 'manifest.json', 'SHA256SUMS', 'SHA256SUMS.sig'])
      await rm(path.join(folder, old));
    await sealInstallableRelease({
      folder,
      installer: demoArchiveInstaller,
      release: {
        version: '1.0.0',
        assets: [
          { name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' },
        ],
      },
      privateKeys: [demoPrivateKey],
    });
    expect(await install(folder)).toMatchObject({
      exitCode: 3,
      reason: `${name} ${reason}. Nothing was installed.`,
    });
    expect(await Bun.file(command).exists()).toBe(false);
    expect(await kept(file('.'))).toEqual([]);
  });
});

describe('install.sh written from the description of a product', () => {
  test('a run killed between the command and its service is finished by the next one', async () => {
    const { root, install, read, command } = await installerMachine();
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0'),
      commonRelease(path.join(root, 'two'), '1.1.0'),
    ]);
    await install(one);
    await copyFile(path.join(two, `demo-tool-${HERE}`), command);
    expect(await read('service')).toBe('1.0.0');
    expect(await install(two)).toMatchObject({
      exitCode: 0,
      report:
        '{"tool":"demo-tool","action":"noop","fromVersion":"1.1.0","toVersion":"1.1.0"}',
    });
    expect(await read('service')).toBe('1.1.0');
  });

  test('a version that updated itself in a way of its own gets the script for a return', async () => {
    const { root, file, install, run } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0');
    await install(release);
    const program = file('.local/share/demo-tool/program');
    await rm(program, { recursive: true });
    expect((await install(release)).report).toContain('"noop"');
    expect(await run([path.join(program, 'install.sh'), '--previous'])).toMatchObject({
      exitCode: 2,
      reason: 'No previous version of Demo Tool is kept here. Nothing was changed.',
    });
  });

  test('installs from an address when it arrives on stdin, and half of it does nothing', async () => {
    const site = await commonRelease(
      path.join(await roots('installer-site-'), 'r'),
      '1.0.0',
    );
    const asked: string[] = [];
    await using server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => {
        const name = path.basename(new URL(request.url).pathname);
        asked.push(name);
        return new Response(Bun.file(path.join(site, name)));
      },
    });
    const { run, read, file } = await installerMachine({
      DEMO_TOOL_RELEASE: `http://127.0.0.1:${server.port}`,
    });
    const script = renderProductInstaller(demoInstaller);
    const piped = (text: string) =>
      run(['-c', 'printf "%s" "$1" | /bin/sh -s -- --json', 'sh', text]);
    expect((await piped(script.slice(0, script.lastIndexOf('main "$@"')))).exitCode).toBe(
      0,
    );
    expect(asked).toEqual([]);
    expect(await piped(script)).toMatchObject({ exitCode: 0 });
    expect(await read('service')).toBe('1.0.0');
    /* Only what this computer needs, the script included: it stays here for `--previous`. */
    expect(asked).toEqual([
      'SHA256SUMS',
      'SHA256SUMS.sig',
      'manifest.json',
      `demo-tool-${HERE}`,
      'install.sh',
    ]);
    expect(await Bun.file(file('calls')).text()).toBe('settle 1.0.0\n');
  });

  /* A Mac has an openssl without Ed25519, so there the check runs in Perl. */
  test.each(['with OpenSSL 3', 'with Perl'])(
    'one good signature is enough and nothing else is: %s',
    async (tools) => {
      const { root, file, install, command } = await installerMachine(
        tools === 'with Perl' ? { PATH: await pathWithoutEd25519() } : {},
      );
      const release = await commonRelease(path.join(root, 'one'), '1.0.0');
      const sums = await readFile(path.join(release, 'SHA256SUMS'));
      const own = sign(null, sums, demoPrivateKey);
      const other = sign(null, sums, generateKeyPairSync('ed25519').privateKey);
      const signatures: [string, Uint8Array[], number][] = [
        ['its own', [own], 0],
        ['its own after another', [other, own], 0],
        ['its own before another', [own, other], 0],
        ['another key', [other], 3],
        ['one changed bit', [own.map((byte, at) => (at === 40 ? byte ^ 1 : byte))], 3],
        [
          'for another list',
          [sign(null, Buffer.from('another list'), demoPrivateKey)],
          3,
        ],
        ['without the last byte', [own.subarray(0, 63)], 3],
        ['three times', [own, own, own], 3],
        ['an empty file', [], 3],
      ];
      for (const [name, parts, code] of signatures) {
        await rm(file('.local'), { recursive: true, force: true });
        await writeFile(path.join(release, 'SHA256SUMS.sig'), Buffer.concat(parts));
        expect((await install(release)).exitCode, name).toBe(code);
        expect(await Bun.file(command).exists(), name).toBe(code === 0);
      }
    },
  );

  test('the address, the version and the program have to agree before anything changes', async () => {
    const { root, run, command, install } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0');
    const script = path.join(release, 'install.sh');
    expect(await run([script, '--from', release, '--version', '1.0.1'])).toMatchObject({
      exitCode: 3,
      reason: 'The release is version 1.0.0, not 1.0.1. Nothing was installed.',
    });
    expect(await run([script, '--version', 'latest'])).toMatchObject({ exitCode: 1 });
    expect(await run([script, '--unknown'])).toMatchObject({
      exitCode: 1,
      reason: expect.stringContaining('Unknown option: --unknown.'),
    });
    /* A program that answers another version than its release. */
    const wrong = await commonRelease(
      path.join(root, 'wrong'),
      '1.0.0',
      demoInstaller,
      '1.0.2',
    );
    expect(await install(wrong)).toMatchObject({
      exitCode: 3,
      reason:
        'The program says that it is demo-tool 1.0.2, not 1.0.0. Nothing was installed.',
    });
    const { run: open } = await installerMachine({
      DEMO_TOOL_RELEASE: 'http://example.com',
    });
    expect(await open([script])).toMatchObject({
      exitCode: 2,
      reason: 'The release address must use https.',
    });
    expect(await Bun.file(command).exists()).toBe(false);
  });

  test('two runs that meet the lock of an ended one do not install together', async () => {
    const slow = path.join(await roots('installer-slow-'), 'bin');
    await mkdir(slow);
    /* Every removal is slow, so the second run judges the old lock before the first one replaced it. */
    await writeFileExactMode(
      path.join(slow, 'rm'),
      '#!/bin/sh\nsleep 0.3\nPATH=/usr/bin:/bin exec rm "$@"\n',
      { mode: 0o755 },
    );
    const { root, install, file, run } = await installerMachine({
      PATH: `${slow}:${SYSTEM_PATH}`,
    });
    const release = await commonRelease(path.join(root, 'one'), '1.0.0');
    await mkdir(file('.local/bin'), { recursive: true });
    const ended = await runProcess(['/bin/sh', '-c', 'echo $$'], root);
    await symlink(ended.stdout.trim(), file('.local/bin/.demo-tool-install.lock'));
    const results = await Promise.all([install(release), install(release)]);
    const codes = results.map(({ exitCode }) => exitCode).toSorted();
    expect(codes).toEqual([0, 2]);
    expect((await run(['-c', 'ls -A "$HOME/.local/bin"'])).stdout.trim()).toBe(
      'demo-tool',
    );
  });

  test('a preview gives way to its release and never the other way round', async () => {
    const { root, install, read } = await installerMachine();
    const versions = ['1.0.0-rc.9', '1.0.0-rc.10', '1.0.0'];
    const [nine, ten, done] = await Promise.all(
      versions.map((version) => commonRelease(path.join(root, version), version)),
    );
    for (const release of [nine, ten, done])
      expect((await install(release ?? '')).exitCode).toBe(0);
    expect(await read('service')).toBe('1.0.0');
    expect(await install(ten ?? '')).toMatchObject({
      exitCode: 2,
      reason:
        'Demo Tool 1.0.0 is installed. It is not replaced with the older version 1.0.0-rc.10.',
    });
  });

  test('a folder may lack the programs of other computers and nothing else', async () => {
    const { root, install } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0');
    await rm(path.join(release, `demo-tool-${OTHER}`));
    expect((await install(release)).exitCode).toBe(0);
    const { install: again } = await installerMachine();
    await rm(path.join(release, 'licenses.txt'));
    expect(await again(release)).toMatchObject({
      exitCode: 3,
      reason: `The folder ${release} has no readable licenses.txt. Nothing was installed.`,
    });
  });

  test('a lock whose number went to another program does not keep the installation out', async () => {
    const { root, install, file } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0');
    await mkdir(file('.local/bin'), { recursive: true });
    await symlink(String(process.pid), file('.local/bin/.demo-tool-install.lock'));
    expect((await install(release)).exitCode).toBe(0);
  });

  test('a takeover link left by a killed installer does not keep the next installation out', async () => {
    const { root, install, file, run } = await installerMachine();
    const release = await commonRelease(path.join(root, 'one'), '1.0.0');
    await mkdir(file('.local/bin'), { recursive: true });
    const ended = await runProcess(['/bin/sh', '-c', 'echo $$'], root);
    const deadPid = ended.stdout.trim();
    await symlink(deadPid, file('.local/bin/.demo-tool-install.lock'));
    await symlink(deadPid, file('.local/bin/.demo-tool-install.lock.takeover'));
    expect((await install(release)).exitCode).toBe(0);
    expect((await run(['-c', 'ls -A "$HOME/.local/bin"'])).stdout.trim()).toBe(
      'demo-tool',
    );
  });
});

describe('the description of an installer', () => {
  const refused = (change: Partial<ProductInstallerDeclaration>) => () =>
    renderProductInstaller({ ...demoInstaller, ...change });

  test('nothing in it can become a command of the shell', async () => {
    expect(refused({ settle: ['install; rm'] })).toThrow('plain word');
    expect(refused({ setup: ['$(id)'] })).toThrow('plain word');
    expect(refused({ program: 'demo' })).toThrow('{system}');
    expect(refused({ program: '../{system}' })).toThrow('plain file name');
    expect(refused({ systems: [] })).toThrow('systems');
    expect(refused({ entry: 'bin/demo-tool' })).toThrow('a single program has none');
    expect(refused({ linux: { settle: ['a b'] } })).toThrow('plain word');
    expect(refused({ program: '{system}.tgz' })).toThrow('needs the path of its command');
    expect(refused({ program: '{system}.tgz', entry: '../demo' })).toThrow('plain path');
    expect(refused({ product: { ...demoProduct, command: '~/bin/demo' } })).toThrow(
      'path',
    );
    const { run, root } = await installerMachine();
    const script = path.join(root, 'install.sh');
    const label = `Max's $(touch "$HOME/owned") Tool`;
    await writeFile(
      script,
      renderProductInstaller({ ...demoInstaller, product: { ...demoProduct, label } }),
    );
    expect((await run([script, '--from', '/nowhere'])).exitCode).toBe(3);
    const release = await roots('installer-label-');
    await writeFile(path.join(release, 'SHA256SUMS'), '');
    await writeFile(path.join(release, 'SHA256SUMS.sig'), 'x');
    expect((await run([script, '--from', release])).exitCode).toBe(3);
    expect((await run(['-c', 'ls "$HOME"'])).stdout).toBe('');
  });

  test('a release without a program it declares is refused, and its owner may seal a part', async () => {
    const folder = await writePrograms(await roots('installer-part-'), '1.0.0');
    await rm(path.join(folder, `demo-tool-${OTHER}`));
    const seal = (partial: boolean) =>
      sealInstallableRelease({
        folder,
        installer: demoInstaller,
        partial,
        release: {
          version: '1.0.0',
          assets: [
            { name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' },
          ],
        },
        privateKeys: [demoPrivateKey],
      });
    await expect(seal(false)).rejects.toMatchObject({
      code: 'installable-release-incomplete',
      message: expect.stringContaining(`demo-tool-${OTHER}`),
    });
    const { manifest } = await seal(true);
    expect(manifest.assets).toHaveLength(demoInstaller.systems.length + 1);
  });

  test('the command line seals with a key from a variable, as a runner keeps it', async () => {
    const root = await roots('installer-cli-');
    await writePrograms(path.join(root, 'release'), '1.0.0');
    await writeFile(
      path.join(root, 'product.ts'),
      `export const installer = ${JSON.stringify(demoInstaller)};\n`,
    );
    await writeFile(
      path.join(root, 'release.json'),
      JSON.stringify({
        version: '1.0.0',
        assets: [
          { name: 'licenses.txt', platform: 'any', arch: 'any', kind: 'licenses' },
        ],
      }),
    );
    const cli = async (args: string[], env: Record<string, string>) => {
      let stdout = '';
      let stderr = '';
      const code = await runDevkitCli({
        args: ['installable', ...args],
        cwd: root,
        env,
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      });
      return { code, stdout, stderr };
    };
    const seal =
      'seal --product product.ts --folder release --release release.json --json'.split(
        ' ',
      );
    const runner = (key: string) => ({
      HOME: root,
      DEMO_TOOL_RELEASE_SIGNING_KEY: key,
      DEMO_TOOL_RELEASE_PREVIOUS_KEY: '',
    });
    expect(await cli(seal, runner(''))).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('installable-release-key-missing'),
    });
    /* An unset secret of a runner is an empty text, and that is no second key. */
    const sealed = await cli(seal, runner(demoPrivateKey));
    expect(sealed, sealed.stderr).toMatchObject({ code: 0 });
    expect(JSON.parse(sealed.stdout)).toMatchObject({ signedWith: ['demo-2026'] });
    expect(
      (await cli('script --product product.ts --output own.sh'.split(' '), {})).code,
    ).toBe(0);
    expect(await Bun.file(path.join(root, 'own.sh')).text()).toBe(
      await Bun.file(path.join(root, 'release/install.sh')).text(),
    );
  });
});
