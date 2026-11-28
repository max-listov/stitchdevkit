import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { coveragePhases, isolatedTestEnvironment } from '../scripts/coverage-test-run.ts';
import {
  type GateBudgetMode,
  gateBudgetLine,
  readGateBudgetMode,
} from '../scripts/gate-budget-line.ts';
import {
  describeGateSelection,
  GATE_SELECTION_ENVIRONMENT,
  GATE_SELECTION_FILE_ENVIRONMENT,
  type GateSelection,
  type GateSelectionRules,
  readGateSelection,
  resolveGateSelection,
} from '../scripts/gate-selection.ts';
import {
  installedLaneSources,
  REPOSITORY_GATE_SELECTION_RULES,
} from '../scripts/gate-selection-rules.ts';
import {
  GATE_BUDGET_SECONDS,
  gateBudgetMode,
  gateBudgetRefusal,
  greenRunVerdict,
} from '../scripts/gates.ts';
import { laneTestArgumentsOf } from '../scripts/runtime-generation-lane.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * A release ran every test whatever it changed: 742 s of gates for the release these tests were
 * written after, and as many again when a first run was red. Measured over past releases, a patch
 * reaches a quarter of the suite's work and a minor version half to three quarters of it.
 */

const rules: GateSelectionRules = {
  sources: ['src/**/*.ts', 'test/**/*.ts', 'tools/**/*.ts', 'structure/**/*.ts'],
  packageManifest: null,
  alwaysRun: (test) => test.startsWith('structure/'),
  machinery: ['tools/gates.ts'],
  machineryRoots: ['tools/'],
  versioned: ['package.json'],
  nativeLane: ['test/b.test.ts', 'structure/tree.test.ts'],
  installedLane: ['test/a.test.ts'],
};

/** A repository released as v1.2.0: two modules with a test each, a test that names a data file, one that reads the tree. */
async function released(): Promise<string> {
  const root = await tempRoot('gate-selection-');
  const files: Record<string, string> = {
    'package.json':
      '{\n  "name": "fixture",\n  "version": "1.2.0",\n  "private": true\n}\n',
    'src/a.ts': "import { shared } from './shared.ts';\nexport const a = shared;\n",
    'src/b.ts': 'export const b = 2;\n',
    'src/shared.ts': 'export const shared = 1;\n',
    'src/generic.ts': 'export const same = <T>(value: T) => value;\n',
    'src/data.json': '{}\n',
    'src/unread.bin': 'x\n',
    'test/a.test.ts': "import { a } from '../src/a.ts';\nexport const subject = a;\n",
    'test/b.test.ts': "import { b } from '../src/b.ts';\nexport const subject = b;\n",
    'test/data.test.ts': "export const file = 'data.json';\n",
    'structure/tree.test.ts': 'export const reads = "the tree";\n',
    'tools/gates.ts': "#!/usr/bin/env bun\nimport './helper.ts';\n",
    'tools/helper.ts': 'export const helper = 1;\n',
    'docs/notes.md': 'notes\n',
  };
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  await git(root, 'init', '--quiet', '--initial-branch=main');
  await git(root, 'add', '.');
  await git(
    root,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'release',
  );
  await git(root, 'tag', 'v1.2.0');
  return root;
}

const resolve = (root: string, environment: Record<string, string> = {}) =>
  resolveGateSelection({ root, rules, environment });
const selected = (selection: GateSelection): string[] => {
  if (selection.mode !== 'selective') throw new Error(`whole run: ${selection.reason}`);
  return selection.suite;
};

test('a change runs the tests whose imports reach it and the ones that always run', async () => {
  const root = await released();
  expect(selected(await resolve(root))).toEqual(['structure/tree.test.ts']);
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = 3;\n');
  const selection = await resolve(root);
  expect(selected(selection)).toEqual(['structure/tree.test.ts', 'test/a.test.ts']);
  if (selection.mode !== 'selective') throw new Error('unreachable');
  expect(selection.base).toBe('v1.2.0');
  expect(selection.changed).toEqual(['src/shared.ts']);
  /* A lane owes its own files among the selected ones, in the lane's order. */
  expect(selection.lane).toEqual(['test/a.test.ts']);
  expect(selection.native).toEqual(['structure/tree.test.ts']);
  expect(describeGateSelection(selection)).toBe(
    '→ gate selection: 2 test file(s), 1 of the native lane, 1 of the installed lane — 1 file(s) changed since v1.2.0; a minor version runs them all',
  );
});

test('a new file, a changed test and a file a test only names are all reached', async () => {
  const root = await released();
  await writeFile(path.join(root, 'test/c.test.ts'), 'export const fresh = true;\n');
  await writeFile(path.join(root, 'test/b.test.ts'), 'export const subject = 5;\n');
  await writeFile(path.join(root, 'src/data.json'), '{"changed":true}\n');
  await writeFile(path.join(root, 'docs/notes.md'), 'a document nothing names\n');
  expect(selected(await resolve(root))).toEqual([
    'structure/tree.test.ts',
    'test/b.test.ts',
    'test/c.test.ts',
    'test/data.test.ts',
  ]);
});

test('the version line of a manifest may change, and nothing else in it', async () => {
  const root = await released();
  const manifest = path.join(root, 'package.json');
  await writeFile(
    manifest,
    '{\n  "name": "fixture",\n  "version": "1.2.1",\n  "private": true\n}\n',
  );
  expect(selected(await resolve(root))).toEqual(['structure/tree.test.ts']);
  await writeFile(
    manifest,
    '{\n  "name": "fixture",\n  "version": "1.2.1",\n  "private": false\n}\n',
  );
  expect(await resolve(root)).toEqual({
    mode: 'full',
    reason: 'package.json changed in more than its version',
  });
});

test('the run is whole wherever the selection cannot be trusted', async () => {
  const cases: Array<[string, (root: string) => Promise<unknown>, string]> = [
    [
      'a new minor version',
      (root) =>
        writeFile(path.join(root, 'package.json'), '{\n  "version": "1.3.0"\n}\n'),
      'a new minor version is proven whole (v1.2.0 was the last release)',
    ],
    [
      'a changed file nothing imports or names',
      (root) => writeFile(path.join(root, 'src/unread.bin'), 'y\n'),
      'src/unread.bin changed, and no test imports or names it',
    ],
    [
      'a removed file nothing names',
      (root) => rm(path.join(root, 'src/unread.bin')),
      'src/unread.bin changed, and no test imports or names it',
    ],
    [
      'the gate machinery',
      (root) =>
        writeFile(path.join(root, 'tools/helper.ts'), 'export const helper = 2;\n'),
      'tools/helper.ts is part of the gate machinery',
    ],
    [
      'no release to compare with',
      (root) => git(root, 'tag', '--delete', 'v1.2.0'),
      'no release tag to compare with',
    ],
    [
      'a source that does not parse',
      (root) => writeFile(path.join(root, 'src/b.ts'), 'export const = ;\n'),
      'the imports of the tree could not be read: ',
    ],
  ];
  for (const [what, change, reason] of cases) {
    const root = await released();
    await change(root);
    const selection = await resolve(root);
    if (selection.mode !== 'full') throw new Error(`${what} was selected from`);
    expect(selection.reason).toStartWith(reason);
  }
  const root = await released();
  expect(await resolve(root, { [GATE_SELECTION_ENVIRONMENT]: 'full' })).toMatchObject({
    mode: 'full',
  });
  expect(
    describeGateSelection(await resolve(root, { [GATE_SELECTION_ENVIRONMENT]: 'full' })),
  ).toStartWith('→ gate selection: every test — ');
});

test('a stage reads the selection of its gate run, and owes everything outside one', async () => {
  expect(await readGateSelection({})).toMatchObject({ mode: 'full' });
  const root = await tempRoot('gate-selection-file-');
  const file = path.join(root, 'gate-selection.json');
  const selection: GateSelection = {
    mode: 'selective',
    reason: 'one file changed',
    base: 'v1.2.0',
    changed: ['src/a.ts'],
    suite: ['test/a.test.ts'],
    total: 3,
    native: [],
    lane: [],
  };
  await writeFile(file, JSON.stringify(selection));
  expect(await readGateSelection({ [GATE_SELECTION_FILE_ENVIRONMENT]: file })).toEqual(
    selection,
  );
  await writeFile(file, JSON.stringify({ mode: 'selective' }));
  await expect(
    readGateSelection({ [GATE_SELECTION_FILE_ENVIRONMENT]: file }),
  ).rejects.toThrow();
});

test('the suite is given the exact files it owes, and a selection of none is refused', () => {
  const [phase] = coveragePhases('/coverage', [], ['test/a.test.ts', 'src/b.test.ts']);
  expect(phase?.argv.slice(-2)).toEqual(['./test/a.test.ts', './src/b.test.ts']);
  expect(() => coveragePhases('/coverage', [], [])).toThrow('at least one file');
  expect(() =>
    coveragePhases('/coverage', ['test/a.test.ts'], ['test/b.test.ts']),
  ).toThrow('no separate phases');
  expect(coveragePhases('/coverage')[0]?.argv.some((arg) => arg.startsWith('./'))).toBe(
    false,
  );
});

test('this repository names lanes the selection can address, and always runs what reads the tree or the archive', () => {
  const lane = installedLaneSources();
  expect(laneTestArgumentsOf(lane)).toHaveLength(lane.length);
  expect(
    laneTestArgumentsOf(['packages/sdk/release/test/runtime-generation.test.ts']),
  ).toEqual(['runtime-generation.test.ts']);
  expect(() =>
    laneTestArgumentsOf(['packages/sdk/release/test/not-in-the-lane.test.ts']),
  ).toThrow('The installed lane does not replay');
  const { alwaysRun } = REPOSITORY_GATE_SELECTION_RULES;
  expect(alwaysRun('test/gates.test.ts', new Set())).toBe(true);
  expect(
    alwaysRun(
      'packages/sdk/test/x.test.ts',
      new Set(['test/fixtures/pack-sdk-artifact.ts']),
    ),
  ).toBe(true);
  expect(
    alwaysRun('packages/sdk/test/x.test.ts', new Set(['packages/sdk/src/index.ts'])),
  ).toBe(false);
});

test('a green run that outlives its budget is refused, by what it owed', () => {
  expect(gateBudgetRefusal('selective', GATE_BUDGET_SECONDS.selective)).toBeNull();
  expect(gateBudgetRefusal('full', GATE_BUDGET_SECONDS.full)).toBeNull();
  expect(gateBudgetRefusal('selective', GATE_BUDGET_SECONDS.selective + 0.1)).toStartWith(
    `gate-budget-exceeded: every stage passed, and the selective run took ${GATE_BUDGET_SECONDS.selective}.1 s against its budget of ${GATE_BUDGET_SECONDS.selective} s.`,
  );
  expect(gateBudgetRefusal('full', 642)).toStartWith(
    'gate-budget-exceeded: every stage passed, and the whole run took 642.0 s against its budget of 600 s.',
  );
  /* A whole run inside the selective budget's length is still judged by its own. */
  expect(gateBudgetRefusal('full', GATE_BUDGET_SECONDS.selective + 100)).toBeNull();
});

test('a green run ends by naming the budget that judged it, and the line is read back as that budget', () => {
  expect(gateBudgetLine('selective', 154.23, 300)).toBe(
    '→ gate budget: the selective run took 154.2 s of its 300 s',
  );
  const modes: GateBudgetMode[] = ['selective', 'full'];
  for (const mode of modes)
    expect(
      readGateBudgetMode(
        `✓ every stage\n${gateBudgetLine(mode, 1, GATE_BUDGET_SECONDS[mode])}\n`,
      ),
    ).toBe(mode);
  /* A run that printed no such line, or printed it inside another, names no budget. */
  expect(readGateBudgetMode('gate-budget-exceeded: every stage passed')).toBeNull();
  /* What a green run prints last is that line, and the release reads the same budget back from it. */
  const patch: GateSelection = {
    mode: 'selective',
    reason: 'one file changed',
    base: 'v1.0.0',
    changed: ['a.ts'],
    suite: ['a.test.ts'],
    total: 9,
    native: [],
    lane: [],
  };
  const green = greenRunVerdict(patch, 154.2);
  expect(green).toEqual({ lastLine: gateBudgetLine('selective', 154.2, 300) });
  expect(
    readGateBudgetMode(`stage output\n${'lastLine' in green ? green.lastLine : ''}\n`),
  ).toBe(gateBudgetMode(patch));
  expect(greenRunVerdict({ mode: 'full', reason: 'a new minor' }, 480)).toEqual({
    lastLine: gateBudgetLine('full', 480, 600),
  });
  expect(greenRunVerdict(patch, GATE_BUDGET_SECONDS.selective + 1)).toHaveProperty(
    'refusal',
  );
  /* The run's own line is its last: an earlier one is somebody's output. */
  expect(
    readGateBudgetMode(
      `${gateBudgetLine('selective', 1, 300)}\n${gateBudgetLine('full', 1, 600)}`,
    ),
  ).toBe('full');
  expect(
    readGateBudgetMode(`a test printed ${gateBudgetLine('selective', 1, 300)}`),
  ).toBeNull();
});

test('a run that owes more than a third of the test files is judged by the whole budget', () => {
  const owing = (suite: number): GateSelection => ({
    mode: 'selective',
    reason: 'files changed',
    base: 'v1.2.0',
    changed: ['src/a.ts'],
    suite: Array.from({ length: suite }, (_, index) => `test/${index}.test.ts`),
    total: 9,
    native: [],
    lane: [],
  });
  expect(gateBudgetMode(owing(3))).toBe('selective');
  expect(gateBudgetMode(owing(4))).toBe('full');
  expect(gateBudgetMode({ mode: 'full', reason: 'a new minor version' })).toBe('full');
  /* The patch that could not be released: green in 330 s, most of the suite owed. */
  expect(gateBudgetRefusal(gateBudgetMode(owing(6)), 330)).toBeNull();
  expect(gateBudgetRefusal(gateBudgetMode(owing(3)), 330)).toStartWith(
    'gate-budget-exceeded: ',
  );
});

test('the tests of a stage do not inherit what the stage was told to run', () => {
  const inherited = {
    [GATE_SELECTION_FILE_ENVIRONMENT]: '/run/gate-selection.json',
    KEPT: '1',
  };
  const environment = isolatedTestEnvironment(inherited, '/scratch');
  expect(environment[GATE_SELECTION_FILE_ENVIRONMENT]).toBeUndefined();
  expect(environment.KEPT).toBe('1');
});
