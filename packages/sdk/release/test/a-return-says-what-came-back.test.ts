import { describe, expect, test } from 'bun:test';
import { cp, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit/fs';
import { statOrNull } from '../../src/fs-presence.ts';
import {
  commonRelease,
  demoArchiveInstaller,
  demoInstaller,
} from './fixtures/installable-common.ts';
import { installerMachine, SYSTEM_PATH } from './fixtures/installer-machine.ts';

const KINDS = [
  { kind: 'one program', declaration: demoInstaller },
  { kind: 'an archive', declaration: demoArchiveInstaller },
];

/**
 * Programs of the system that end the installer before the call with the number in `kill-at`. The three
 * of them make every change of a file; `sed` is the first program after an answer of `settle`.
 */
async function killingPrograms(folder: string): Promise<string> {
  await mkdir(folder);
  for (const name of ['mv', 'ln', 'rm', 'sed'])
    await writeFileExactMode(
      path.join(folder, name),
      `#!/bin/sh
PATH=\${PATH#*:}
if [ -e "$HOME/kill-at" ] && { [ ${name} != sed ] || [ -e "$HOME/.local/share/demo-tool/program/unfinished" ]; }; then
  read -r calls <"$HOME/calls-made"
  calls=$((calls + 1))
  printf '%s\\n' "$calls" >"$HOME/calls-made"
  read -r target <"$HOME/kill-at"
  if [ "$calls" = "$target" ]; then
    read -r pid <"$HOME/installer"
    kill -9 "$pid"
    exit 1
  fi
fi
exec ${name} "$@"
`,
      { mode: 0o755 },
    );
  return `${folder}:${SYSTEM_PATH}`;
}

/** Whether the installer keeps the note of a run that has not ended. */
const isNoted = async (program: string) =>
  (await statOrNull(path.join(program, 'unfinished'))) !== null;

/** A home with 1.0.0 and then 1.1.0, and a way to run its installer up to one of its steps. */
async function updatedMachine(declaration: (typeof KINDS)[number]['declaration']) {
  const machine = await installerMachine();
  const { root, home, file, install, run, read, command } = machine;
  const [one, two, three] = await Promise.all(
    ['1.0.0', '1.1.0', '1.2.0'].map(
      async (version) =>
        await commonRelease(path.join(root, version), version, declaration),
    ),
  );
  const killing = await killingPrograms(path.join(root, 'killing'));
  const program = file('.local/share/demo-tool/program');
  const saved = path.join(root, 'saved-home');
  const answer = async () => (await run([command, '--version'])).stdout;
  return {
    ...machine,
    program,
    releases: { one: one ?? '', two: two ?? '', three: three ?? '' },
    answer,
    back: async () =>
      await run([path.join(program, 'install.sh'), '--previous', '--json']),
    save: async () => {
      await rm(saved, { recursive: true, force: true });
      await cp(home, saved, {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    },
    restore: async () => {
      await rm(home, { recursive: true });
      await cp(saved, home, {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
      });
    },
    /** Whether the installer was killed: false says that it has fewer steps. */
    killedAt: async (step: number, args: readonly string[]) => {
      await writeFile(file('kill-at'), String(step));
      await writeFile(file('calls-made'), '0');
      await run([
        '-c',
        `PATH='${killing}' /bin/sh -c 'echo $$ >"$HOME/installer"; exec /bin/sh "$@"' sh "$@" & wait $!`,
        'sh',
        ...args,
      ]);
      await rm(file('kill-at'));
      return Number(await read('calls-made')) >= step;
    },
    install,
  };
}

/** The first step at which the command is 1.2.0 already, and its service is not. */
async function killedAfterReplacement(
  machine: Awaited<ReturnType<typeof updatedMachine>>,
) {
  const { install, releases, save, restore, killedAt, answer } = machine;
  await install(releases.one);
  await install(releases.two);
  await save();
  const args = [
    path.join(releases.three, 'install.sh'),
    '--json',
    '--from',
    releases.three,
  ];
  for (let step = 1; ; step++) {
    await restore();
    if (!(await killedAt(step, args))) throw new Error('no step after the replacement');
    if ((await answer()) === 'demo-tool 1.2.0') return;
  }
}

describe.each(KINDS)('a killed run of $kind', ({ declaration }) => {
  test('an update killed at any step returns to the version it was replacing', async () => {
    const machine = await updatedMachine(declaration);
    const { install, releases, save, restore, killedAt, answer, back, read, program } =
      machine;
    await install(releases.one);
    await install(releases.two);
    await save();
    const script = path.join(releases.three, 'install.sh');
    const seen = { untouched: 0, stopped: 0, replaced: 0 };
    for (let step = 1; ; step++) {
      await restore();
      const killed = await killedAt(step, [script, '--json', '--from', releases.three]);
      if (!killed) break;
      const replaced = (await answer()) === 'demo-tool 1.2.0';
      const noted = await isNoted(program);
      const returned = await back();
      expect(returned, `step ${step}: ${returned.stderr}`).toMatchObject({ exitCode: 0 });
      /* Before its first note the update has changed nothing, and the return is an ordinary one. */
      const expected = replaced || noted ? '1.1.0' : '1.0.0';
      expect(await answer(), `step ${step}`).toBe(`demo-tool ${expected}`);
      expect(await read('service'), `step ${step}`).toBe(expected);
      if (replaced) seen.replaced++;
      else if (noted) seen.stopped++;
      else seen.untouched++;
    }
    expect(seen.untouched).toBeGreaterThan(0);
    expect(seen.stopped).toBeGreaterThan(1);
    expect(seen.replaced).toBeGreaterThan(3);
  });

  test('a return killed at any step is ended by the next one', async () => {
    const machine = await updatedMachine(declaration);
    const { install, releases, save, restore, killedAt, answer, back, read, program } =
      machine;
    await install(releases.one);
    await install(releases.two);
    await save();
    const seen = { returned: 0, over: 0 };
    for (let step = 1; ; step++) {
      await restore();
      const kept = path.join(program, 'install.sh');
      if (!(await killedAt(step, [kept, '--previous', '--json']))) break;
      /* A return whose last note is gone is over, and the next one goes forward. */
      const over = (await answer()) === 'demo-tool 1.0.0' && !(await isNoted(program));
      const returned = await back();
      expect(returned, `step ${step}: ${returned.stderr}`).toMatchObject({ exitCode: 0 });
      const expected = over ? '1.1.0' : '1.0.0';
      expect(await answer(), `step ${step}`).toBe(`demo-tool ${expected}`);
      expect(await read('service'), `step ${step}`).toBe(expected);
      if (over) seen.over++;
      else seen.returned++;
    }
    expect(seen.returned).toBeGreaterThan(5);
    expect(seen.over).toBeGreaterThan(0);
  });

  test('a new version that went silent after a killed update gives way to the one that worked', async () => {
    const machine = await updatedMachine(declaration);
    const { answer, back, file, program } = machine;
    await killedAfterReplacement(machine);
    await writeFile(file('silent-1.2.0'), '');
    expect(await back()).toMatchObject({ exitCode: 0 });
    expect(await answer()).toBe('demo-tool 1.1.0');
    expect(await isNoted(program)).toBe(false);
  });

  test('a repeated installation after a killed one keeps the version that worked for the return', async () => {
    const machine = await updatedMachine(declaration);
    const { install, releases, answer, back } = machine;
    await killedAfterReplacement(machine);
    expect(await install(releases.three)).toMatchObject({ exitCode: 0 });
    expect(await back()).toMatchObject({ exitCode: 0 });
    expect(await answer()).toBe('demo-tool 1.1.0');
  });
});

describe('a return to an installation of another kind', () => {
  /** 1.0.0 knows no `settle`; its own way finds the service of 1.1.0 at work and is content. */
  async function returned(blind: readonly string[], content = true) {
    const machine = await installerMachine();
    const { root, file, install, run, command } = machine;
    await mkdir(path.dirname(command), { recursive: true });
    const old = await commonRelease(path.join(root, 'old'), '1.0.0', demoInstaller);
    const own = await readFile(
      path.join(old, `demo-tool-${process.platform}-${process.arch}`),
      'utf8',
    );
    await writeFileExactMode(command, own, { mode: 0o755 });
    await writeFile(file('refuses-1.0.0'), '1');
    await writeFile(file('tells'), '');
    if (content) await writeFile(file('content-1.0.0'), '');
    for (const version of blind) await writeFile(file(`blind-${version}`), '');
    const declaration = { ...demoInstaller, settleEarlier: ['service', 'start'] };
    const release = async (version: string) =>
      await commonRelease(path.join(root, version), version, declaration);
    await install(await release('1.1.0'));
    const kept = file('.local/share/demo-tool/program/install.sh');
    const { exitCode, stdout } = await run([kept, '--previous']);
    return { ...machine, release, exitCode, says: stdout.trim() };
  }

  test('says that only the command returned, and which version its service runs', async () => {
    const only = 'Only the command of Demo Tool returned to 1.0.0.';
    const named = `${only} Its service runs version 1.1.0.`;
    expect(await returned([])).toMatchObject({ exitCode: 0, says: named });
    /* The command that is back does not know it, and the one it replaced does. */
    expect(await returned(['1.0.0'])).toMatchObject({ exitCode: 0, says: named });
    expect(await returned(['1.0.0', '1.1.0'])).toMatchObject({
      exitCode: 0,
      says: `${only} Which version its service runs is not known.`,
    });
  });

  test('says that it is back when its service is back too', async () => {
    expect(await returned([], false)).toMatchObject({
      exitCode: 0,
      says: 'Demo Tool 1.0.0 is back.',
    });
  });

  test('an update that fails says the same of the version it goes back to', async () => {
    const { file, install, release } = await returned([]);
    await writeFile(file('service'), '0.9.0\n');
    await writeFile(file('refuses-1.2.0'), '4');
    expect(await install(await release('1.2.0'))).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.2.0 does not start. The port is taken. Only the command is version 1.0.0 again. Its service runs version 0.9.0.',
    });
  });

  test('a failed update asks the newer build which service runs and leaves the returned binary ctime untouched after settle', async () => {
    const { root, file, install, command } = await installerMachine();
    const declaration = { ...demoInstaller, settleEarlier: ['service', 'start'] };
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', declaration),
    ]);
    await mkdir(path.dirname(command), { recursive: true });
    await cp(path.join(one, `demo-tool-${process.platform}-${process.arch}`), command);
    const initialInode = (await lstat(command)).ino;
    /* 1.0.0 predates `settle` and `status --brief --json`, while 1.1.0 knows both. */
    await writeFile(file('refuses-1.0.0'), '1');
    await writeFile(file('no-status-1.0.0'), '');
    await writeFile(file('tells'), '');
    await writeFile(file('record-ctime'), '');
    await writeFile(file('refuses-1.1.0'), '4');

    const failed = await install(two);
    expect(failed).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.1.0 does not start. The port is taken. Version 1.0.0 is back and runs.',
    });
    const afterStat = await lstat(command);
    expect(afterStat.ino).toBe(initialInode);
    const [settledCtime, settledAt] = (await readFile(file('settled-ctime'), 'utf8'))
      .trim()
      .split(' ')
      .map(Number);
    expect(afterStat.ctimeMs / 1000).toBeLessThanOrEqual(settledAt ?? 0);
    expect(afterStat.ctimeMs / 1000).toBeCloseTo(settledCtime ?? 0, 3);
  });

  test('returning with --previous to an earlier single-file binary leaves its ctime untouched after settle', async () => {
    const { root, file, install, run, command } = await installerMachine();
    const declaration = { ...demoInstaller, settleEarlier: ['service', 'start'] };
    const [one, two] = await Promise.all([
      commonRelease(path.join(root, 'one'), '1.0.0', declaration),
      commonRelease(path.join(root, 'two'), '1.1.0', declaration),
    ]);
    await mkdir(path.dirname(command), { recursive: true });
    await cp(path.join(one, `demo-tool-${process.platform}-${process.arch}`), command);
    const initialInode = (await lstat(command)).ino;
    await writeFile(file('refuses-1.0.0'), '1');
    await writeFile(file('no-status-1.0.0'), '');
    await writeFile(file('tells'), '');
    expect(await install(two)).toMatchObject({ exitCode: 0 });

    await writeFile(file('record-ctime'), '');
    const kept = file('.local/share/demo-tool/program/install.sh');
    const back = await run([kept, '--previous']);
    expect(back).toMatchObject({ exitCode: 0 });
    expect(back.stdout.trim()).toBe('Demo Tool 1.0.0 is back.');
    const afterStat = await lstat(command);
    expect(afterStat.ino).toBe(initialInode);
    const [settledCtime, settledAt] = (await readFile(file('settled-ctime'), 'utf8'))
      .trim()
      .split(' ')
      .map(Number);
    expect(afterStat.ctimeMs / 1000).toBeLessThanOrEqual(settledAt ?? 0);
    expect(afterStat.ctimeMs / 1000).toBeCloseTo(settledCtime ?? 0, 3);
  });
});
