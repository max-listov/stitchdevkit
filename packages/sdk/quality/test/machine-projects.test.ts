import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type MachineProjects,
  MachineProjectsSchema,
} from 'stitchdevkit/project/browser';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import {
  createMachineReader,
  type MachineSource,
  thisMachine,
} from '../src/project/machine.ts';
import { createProjectReader, machineSource } from '../src/project/reader.ts';

const tempRoot = temporaryRoots();

async function checkout(directory: string, passport?: unknown): Promise<string> {
  await mkdir(path.join(directory, '.git'), { recursive: true });
  if (passport !== undefined)
    await writeFile(path.join(directory, '.passport.json'), JSON.stringify(passport));
  return directory;
}

const named = (project: string, source?: string) => ({
  identity: { repositoryId: `acme/${source ? `${project}-work` : project}`, project },
  ...(source ? { source: { repositoryId: source } } : {}),
});

/** A machine with a home folder and its repositories beside it, and a count of what was read. */
async function machine(over: Partial<MachineSource> = {}) {
  /* A temporary folder lies under one no machine keeps repositories in, so the machine is a folder deeper. */
  const root = path.join(await tempRoot('machine-projects-'), 'machine');
  const home = path.join(root, 'home/me');
  const folder = path.join(root, 'repositories');
  await mkdir(home, { recursive: true });
  await checkout(path.join(folder, 'atlas/atlas'), named('atlas'));
  await checkout(path.join(folder, 'atlas/atlas-work'), named('atlas', 'acme/atlas'));
  await checkout(path.join(folder, 'borealis'), named('borealis'));
  const real = thisMachine();
  const looked: string[] = [];
  const declaration = path.join(root, 'etc/projects');
  const read = createMachineReader(createProjectReader(machineSource), {
    ...real,
    home,
    folders: (directory) => {
      looked.push(directory);
      return real.folders(directory);
    },
    ...over,
  });
  const declare = async (text: string) => {
    await mkdir(path.dirname(declaration), { recursive: true });
    await writeFile(declaration, text);
  };
  return {
    ...{ root, home, folder, looked, declare },
    ask: (...near: string[]) => read({ near, declaration }),
  };
}

function found(answer: MachineProjects) {
  if (answer.status !== 'found') throw new Error(`${answer.reason}: ${answer.detail}`);
  return answer;
}

const keys = (answer: MachineProjects) =>
  found(answer).projects.map(({ project, dir }) => project ?? path.basename(dir));

test('the folder a machine names holds every project once, the working half inside it', async () => {
  const { folder, declare, ask } = await machine();
  await checkout(path.join(folder, 'more/deeper/cirrus'), named('cirrus'));
  await checkout(path.join(folder, 'nobodys'));
  await mkdir(path.join(folder, 'notes/docs/backlog'), { recursive: true });
  await mkdir(path.join(folder, 'data/2026'), { recursive: true });
  await declare(`${folder}\n`);
  const answer = found(await ask());
  expect(MachineProjectsSchema.parse(answer)).toEqual(answer);
  expect(answer).toMatchObject({ folder, source: 'declared', unread: [] });
  expect(keys(answer)).toEqual(['atlas', 'borealis', 'cirrus', 'nobodys', 'notes']);
  expect(answer.projects[0]).toMatchObject({
    project: 'atlas',
    dir: path.join(folder, 'atlas/atlas'),
    repository: 'acme/atlas',
    checkouts: [
      { dir: path.join(folder, 'atlas/atlas'), role: 'source', current: false },
      { dir: path.join(folder, 'atlas/atlas-work'), role: 'private-workspace' },
    ],
  });
});

test('checkouts of one project in two folders are one project', async () => {
  const { folder, declare, ask } = await machine();
  const second = await checkout(path.join(folder, 'old/borealis'), named('borealis'));
  await declare(folder);
  const answer = found(await ask());
  expect(keys(answer)).toEqual(['atlas', 'borealis']);
  expect(answer.projects[1]?.checkouts.map(({ dir }) => dir)).toEqual([
    path.join(folder, 'borealis'),
    second,
  ]);
});

test('a second worktree is no second project, and neither is a link', async () => {
  const { folder, declare, ask } = await machine();
  await declare(folder);
  const before = keys(await ask());
  const worktree = path.join(folder, 'spike');
  await mkdir(path.join(worktree, 'docs/backlog'), { recursive: true });
  await writeFile(
    path.join(worktree, '.git'),
    'gitdir: ../borealis/.git/worktrees/spike\n',
  );
  await symlink(path.join(folder, 'borealis'), path.join(folder, 'again'));
  expect(keys(await ask())).toEqual(before);
  /* The control: the same folder with a repository of its own is one. */
  await rm(path.join(worktree, '.git'));
  await checkout(worktree, named('spike'));
  expect(keys(await ask())).toEqual([...before, 'spike']);
});

test('without a name the folder is where most of the repositories asked about lie', async () => {
  const { root, folder, ask } = await machine();
  const elsewhere = await checkout(path.join(root, 'elsewhere/lone'), named('lone'));
  const inside = path.join(folder, 'atlas/atlas/packages');
  await mkdir(inside);
  const answer = found(await ask(elsewhere, inside, path.join(folder, 'borealis')));
  expect(answer).toMatchObject({ folder, source: 'derived' });
  expect(keys(answer)).toEqual(['atlas', 'borealis']);
});

test('the home folder is not walked: neither derived, nor named on macOS', async () => {
  const { root, home, folder, looked, declare, ask } = await machine({
    platform: 'darwin',
  });
  await checkout(path.join(home, 'stray'), named('stray'));
  const derived = await ask(path.join(home, 'stray'));
  expect(derived).toMatchObject({ status: 'unknown', reason: 'not-declared' });
  for (const wide of [home, path.dirname(home), root]) {
    await declare(wide);
    expect(await ask()).toMatchObject({ status: 'unknown', reason: 'folder-is-home' });
  }
  expect(looked).toEqual([]);
  /* The controls: a folder in the home, and a home on a system that guards nothing in it. */
  await checkout(path.join(home, 'projects/own'), named('own'));
  await declare(path.join(home, 'projects'));
  expect(keys(await ask())).toEqual(['own']);
  await declare(folder);
  expect(keys(await ask())).toEqual(['atlas', 'borealis']);
});

test('a home folder is walked where the machine names it and nothing is guarded', async () => {
  const { home, declare, ask } = await machine({ platform: 'linux' });
  await checkout(path.join(home, 'own'), named('own'));
  await declare(home);
  expect(keys(await ask())).toEqual(['own']);
});

test('a name that leads nowhere is said and is not an empty machine', async () => {
  const { folder, declare, ask } = await machine();
  expect(await ask()).toMatchObject({ status: 'unknown', reason: 'not-declared' });
  await declare('repositories\n');
  expect(await ask(path.join(folder, 'borealis'))).toMatchObject({
    reason: 'declaration-invalid',
  });
  await declare(path.join(folder, 'gone'));
  expect(await ask(path.join(folder, 'borealis'))).toMatchObject({
    reason: 'folder-unreadable',
  });
});

test('a folder with too much in it is named and not walked', async () => {
  const { folder, declare, ask } = await machine();
  for (let index = 0; index <= 500; index += 1)
    await mkdir(path.join(folder, 'data', String(index)), { recursive: true });
  await declare(folder);
  const answer = found(await ask());
  expect(answer.unread).toEqual([path.join(folder, 'data')]);
  expect(keys(answer)).toEqual(['atlas', 'borealis']);
});

test('a second call reads nothing, and a new project is seen', async () => {
  const { folder, looked, declare, ask } = await machine();
  await declare(folder);
  // sleeps: the window after which a stamp may stand for the content.
  await Bun.sleep(80);
  await ask();
  const first = looked.length;
  expect(first).toBeGreaterThan(0);
  await ask();
  expect(looked).toHaveLength(first);
  await checkout(path.join(folder, 'atlas/new'), named('new'));
  expect(keys(await ask())).toContain('new');
});

test('the command names the folder once for the machine and prints the list as JSON', async () => {
  const { root, home, folder } = await machine();
  const cli = path.resolve(import.meta.dir, '../src/project/machine-cli.ts');
  const run = async (cwd: string, ...args: string[]) => {
    const { exitCode, stdout } = await runProcess(
      [
        ...(['bun', '-e'] as const),
        `const { runMachineProjectsCli } = await import(${JSON.stringify(cli)});
         process.exit(await runMachineProjectsCli(${JSON.stringify(args)}, { cwd: process.cwd(), out: console.log, err: console.error }));`,
      ],
      cwd,
      { environmentWith: { HOME: home, [NODE_ROOT_ENVIRONMENT]: root } },
    );
    return { code: exitCode, lines: stdout.trim().split('\n') };
  };
  expect((await run(folder, 'folder', '.')).lines).toEqual([
    `${root}/etc/stitch/projects: ${folder}`,
  ]);
  expect(await readFile(path.join(root, 'etc/stitch/projects'), 'utf8')).toBe(
    `${folder}\n`,
  );
  expect(await readdir(path.join(root, 'etc/stitch'))).toEqual(['projects']);
  const { code, lines } = await run(root, '--json');
  expect(code).toBe(0);
  const printed = JSON.parse(lines.join('\n'));
  expect(printed.schema).toBe('machine-projects/v1');
  expect(keys(MachineProjectsSchema.parse(printed))).toEqual(['atlas', 'borealis']);
  expect((await run(root, 'folder', 'nowhere')).code).toBe(1);
  expect((await run(root, '--all')).code).toBe(64);
});
