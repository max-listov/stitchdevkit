import { describe, expect, test } from 'bun:test';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { renderProductInstaller } from 'stitchdevkit/release/installable';
import {
  commonRelease,
  DEMO_NOTES,
  demoArchiveInstaller,
  demoData,
  demoInstaller,
} from './fixtures/installable-common.ts';
import { installerMachine } from './fixtures/installer-machine.ts';

const KINDS = [
  { kind: 'one program', declaration: { ...demoInstaller, ...demoData } },
  { kind: 'an archive', declaration: { ...demoArchiveInstaller, ...demoData } },
];

/** A home with 1.0.0 and its notes, the releases after it, and what a test asks of them. */
async function withNotes(declaration: (typeof KINDS)[number]['declaration']) {
  const machine = await installerMachine();
  const { root, file, install, read, run, command } = machine;
  const [one, two, three] = await Promise.all(
    ['1.0.0', '1.1.0', '1.2.0'].map((version) =>
      commonRelease(path.join(root, version), version, declaration),
    ),
  );
  if (!one || !two || !three) throw new Error('three releases');
  await install(one);
  await writeFile(file(DEMO_NOTES), '1.0.0\n');
  await writeFile(file(`${DEMO_NOTES}-wal`), 'the last writes\n');
  await writeFile(file('reads-own-1.0.0'), '');
  const program = file('.local/share/demo-tool/program');
  return {
    ...machine,
    two,
    three,
    program,
    previous: () => run([path.join(program, 'install.sh'), '--previous', '--json']),
    /** The version of the command and of its service, and the notes with what lies beside them. */
    state: async () => ({
      command: (await run([command, '--version'])).stdout,
      service: await read('service').catch(() => null),
      notes: await read(DEMO_NOTES),
      last: await read(`${DEMO_NOTES}-wal`).catch(() => null),
      copies: (await readdir(program)).filter((name) => /^(?:data|newer)/.test(name)),
    }),
    /** Kills the installation of a release where the home makes the demo wait. */
    killed: async (release: string, waits: string) => {
      await rm(file('waiting'), { force: true });
      await writeFile(file(waits), '');
      await run([
        '-c',
        '"$0" "$1/install.sh" --json --from "$1" & while [ ! -e "$HOME/waiting" ]; do sleep 0.05; done; kill -9 $!; wait $!',
        '/bin/sh',
        release,
      ]);
      await rm(file(waits));
    },
  };
}

const BEFORE = {
  command: 'demo-tool 1.0.0',
  service: '1.0.0',
  notes: '1.0.0',
  last: 'the last writes',
  copies: [],
};
const AFTER = {
  command: 'demo-tool 1.1.0',
  service: '1.1.0',
  notes: '1.1.0',
  last: '1.1.0',
  copies: [],
};

describe.each(KINDS)('data of $kind', ({ declaration }) => {
  test('a version that changed them and does not start leaves them as they were', async () => {
    const { file, install, two, read, state } = await withNotes(declaration);
    await writeFile(file('migrates-1.1.0'), '');
    await writeFile(file('refuses-1.1.0'), '1');
    await writeFile(file('calls'), '');
    expect(await install(two)).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.1.0 does not start. The port is taken. Version 1.0.0 is back and runs.',
    });
    expect(await state()).toEqual(BEFORE);
    /* The newer version is the one that is asked: the older one may be from before those words. */
    expect((await read('calls')).split('\n')).toEqual([
      'paused by 1.1.0',
      'settle 1.1.0',
      'paused by 1.1.0',
      'settle 1.0.0',
      'resumed by 1.1.0',
    ]);
  });

  test('a service that changed them and does not answer gives way too', async () => {
    const { file, install, two, state } = await withNotes(declaration);
    await writeFile(file('stalls-1.1.0'), '');
    expect(await install(two)).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.1.0 does not start. The service does not answer. Version 1.0.0 is back and runs.',
    });
    expect(await state()).toEqual(BEFORE);
  });

  test('a version that starts keeps what it made of them, and one that cannot read them gives way to it', async () => {
    const { file, install, two, previous, state } = await withNotes(declaration);
    await writeFile(file('migrates-1.1.0'), '');
    expect(await install(two)).toMatchObject({ exitCode: 0 });
    expect(await state()).toEqual(AFTER);
    expect(await previous()).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.0.0 does not start. The notes are of version 1.1.0. Version 1.1.0 is back and runs.',
    });
    expect(await state()).toEqual(AFTER);
  });

  test('nothing is replaced when the product does not stop or its data cannot be copied', async () => {
    const { file, install, two, state } = await withNotes(declaration);
    await writeFile(file('migrates-1.1.0'), '');
    await writeFile(file('runs-on-1.1.0'), '');
    expect(await install(two)).toMatchObject({
      exitCode: 1,
      reason:
        'Demo Tool 1.1.0 was not installed. The service does not stop. Version 1.0.0 stays and runs.',
    });
    expect(await state()).toEqual(BEFORE);
    await rm(file('runs-on-1.1.0'));
    /* A link that leads to itself cannot be followed by any account. */
    await rename(file(DEMO_NOTES), file('kept'));
    await rm(file('reads-own-1.0.0'));
    await symlink('notes.db', file(DEMO_NOTES));
    const unread = await install(two);
    expect(unread.exitCode).toBe(1);
    expect(unread.reason).toContain('Its data could not be copied to');
    expect(unread.reason).toEndWith('Version 1.0.0 stays and runs.');
    await rename(file('kept'), file(DEMO_NOTES));
    expect(await state()).toEqual(BEFORE);
  });

  test('after a killed update that does not run, the next one starts from the version before and its data', async () => {
    const { file, install, two, three, killed, previous, state } =
      await withNotes(declaration);
    await writeFile(file('migrates-1.1.0'), '');
    await writeFile(file('refuses-1.1.0'), '1');
    await killed(two, 'waits-after-1.1.0');
    expect(await state()).toMatchObject({ command: 'demo-tool 1.1.0', notes: '1.1.0' });
    expect(await previous()).toMatchObject({ exitCode: 0 });
    expect(await state()).toEqual(BEFORE);

    await killed(two, 'waits-after-1.1.0');
    /* 1.2.0 fails too, and what returns is not the version nobody has seen running. */
    await writeFile(file('refuses-1.2.0'), '1');
    expect(await install(three)).toMatchObject({
      exitCode: 1,
      reason: expect.stringContaining('Version 1.0.0 is back and runs.'),
      stderr: expect.stringContaining(
        'A run that was interrupted left Demo Tool 1.1.0 that does not start.',
      ),
    });
    expect(await state()).toEqual(BEFORE);
  });

  test('an update killed in its pause leaves nothing stopped, also when the next one comes to nothing', async () => {
    const { file, install, root, two, killed, state } = await withNotes(declaration);
    await killed(two, 'waits-in-pause-1.0.0');
    expect(await state()).toMatchObject({ command: 'demo-tool 1.0.0', service: null });
    /* A release of which only the installer arrived. */
    const cut = path.join(root, 'cut');
    await mkdir(cut);
    await copyFile(path.join(two, 'install.sh'), path.join(cut, 'install.sh'));
    expect(await install(cut)).not.toMatchObject({ exitCode: 0 });
    expect(await state()).toMatchObject({ ...BEFORE, copies: expect.anything() });
    await rm(file('reads-own-1.0.0'));
    expect(await install(two)).toMatchObject({ exitCode: 0 });
    expect((await state()).copies).toEqual([]);
  });

  test('a return killed before the program is back is ended without the newer version', async () => {
    const { file, install, two, read, killed, previous, state } =
      await withNotes(declaration);
    await writeFile(file('migrates-1.1.0'), '');
    await writeFile(file('refuses-1.1.0'), '1');
    await killed(two, 'waits-in-pause-1.1.0');
    expect(await state()).toMatchObject({ command: 'demo-tool 1.1.0', service: null });
    /* It would run by now, and it would change the data that are on their way back. */
    await rm(file('refuses-1.1.0'));
    await writeFile(file('calls'), '');
    expect(await previous()).toMatchObject({ exitCode: 0 });
    expect(await read('calls')).not.toContain('settle 1.1.0');
    expect(await state()).toEqual(BEFORE);
    expect(await install(two)).toMatchObject({ exitCode: 0 });
    expect(await state()).toEqual(AFTER);
  });

  test('a killed update that runs keeps its data', async () => {
    const { file, install, two, killed, state } = await withNotes(declaration);
    await writeFile(file('migrates-1.1.0'), '');
    await killed(two, 'waits-after-1.1.0');
    expect(await install(two)).toMatchObject({
      exitCode: 0,
      report:
        '{"tool":"demo-tool","action":"updated","fromVersion":"1.0.0","toVersion":"1.1.0"}',
    });
    expect(await state()).toEqual(AFTER);
  });
});

test('a folder returns whole, and a link to the data stays a link', async () => {
  const folder = '.local/share/demo-tool/library';
  const { root, file, install, read } = await installerMachine();
  const declaration = {
    ...demoInstaller,
    data: { ...demoData.data, paths: [folder, DEMO_NOTES] },
  };
  const [one, two] = await Promise.all([
    commonRelease(path.join(root, 'one'), '1.0.0', declaration),
    commonRelease(path.join(root, 'two'), '1.1.0', declaration),
  ]);
  await install(one);
  await mkdir(file(`${folder}/deep`), { recursive: true });
  await writeFile(file(`${folder}/deep/page`), 'a page');
  await writeFile(file('elsewhere.db'), '1.0.0\n');
  await symlink(file('elsewhere.db'), file(DEMO_NOTES));
  await writeFile(file('migrates-1.1.0'), '');
  await writeFile(file('refuses-1.1.0'), '1');
  expect(await install(two)).toMatchObject({ exitCode: 1 });
  expect(await read(`${folder}/deep/page`)).toBe('a page');
  expect(await read('elsewhere.db')).toBe('1.0.0');
  expect(await readFile(file(DEMO_NOTES), 'utf8')).toBe('1.0.0\n');
});

test('data are named from the home folder, start again with settle and are not the folder of the installer', () => {
  const rendered = (paths: string[], rest = {}) =>
    renderProductInstaller({
      ...demoInstaller,
      ...rest,
      data: { ...demoData.data, paths },
    });
  expect(rendered(['Library/Application Support/Demo/notes.db', DEMO_NOTES])).toContain(
    `data='Library/Application Support/Demo/notes.db\n${DEMO_NOTES}'`,
  );
  for (const place of [
    '/etc/demo',
    '../notes.db',
    '.local/../notes.db',
    '.',
    'a//b',
    "it's",
  ])
    expect(() => rendered([place])).toThrow('a path from the home folder');
  for (const place of [
    '.local',
    '.local/share/demo-tool',
    '.local/share/demo-tool/program/x',
  ])
    expect(() => rendered([place])).toThrow('belongs to this installer');
  expect(() => rendered([DEMO_NOTES], { settle: undefined })).toThrow(
    'takes its service over again with `settle`',
  );
});
