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
    'test/data.test.ts': "export const file = '../src/data.json';\n",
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

test('a file of a tree in another language selects the tests that reach the file that builds it', async () => {
  const root = await released();
  await mkdir(path.join(root, 'native/cmd'), { recursive: true });
  await writeFile(path.join(root, 'native/cmd/main.go'), 'package main\n');
  /* Without the rule nothing imports or names the file, so the run is whole. */
  expect((await resolve(root)).mode).toBe('full');
  const withTree: GateSelectionRules = {
    ...rules,
    sourceTrees: [{ prefix: 'native/', readBy: 'src/b.ts' }],
  };
  const selection = await resolveGateSelection({
    root,
    rules: withTree,
    environment: {},
  });
  expect(selected(selection)).toEqual(['structure/tree.test.ts', 'test/b.test.ts']);
  /* This repository's switch module is such a tree, built by its script. */
  expect(REPOSITORY_GATE_SELECTION_RULES.sourceTrees).toEqual([
    { prefix: 'traffic-switch/', readBy: 'scripts/traffic-switch.ts' },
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
    source: { kind: 'release-tag', tag: 'v1.2.0' },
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
    source: { kind: 'release-tag', tag: 'v1.0.0' },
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

test('a run that owes more than a third of the test files or lanes is judged by the whole budget', () => {
  const owing = (
    suite: number,
    extra: {
      native?: number;
      nativeTotal?: number;
      lane?: number;
      laneTotal?: number;
    } = {},
  ): GateSelection => ({
    mode: 'selective',
    reason: 'files changed',
    base: 'v1.2.0',
    source: { kind: 'release-tag', tag: 'v1.2.0' },
    changed: ['src/a.ts'],
    suite: Array.from({ length: suite }, (_, index) => `test/${index}.test.ts`),
    total: 9,
    native: Array.from({ length: extra.native ?? 0 }, (_, i) => `native/${i}.test.ts`),
    ...(extra.nativeTotal === undefined ? {} : { nativeTotal: extra.nativeTotal }),
    lane: Array.from({ length: extra.lane ?? 0 }, (_, i) => `lane/${i}.test.ts`),
    ...(extra.laneTotal === undefined ? {} : { laneTotal: extra.laneTotal }),
  });
  expect(gateBudgetMode(owing(3))).toBe('selective');
  expect(gateBudgetMode(owing(4))).toBe('full');
  expect(gateBudgetMode(owing(2, { native: 3, nativeTotal: 9 }))).toBe('selective');
  expect(gateBudgetMode(owing(2, { native: 4, nativeTotal: 9 }))).toBe('full');
  expect(gateBudgetMode(owing(2, { lane: 2, laneTotal: 6 }))).toBe('selective');
  expect(gateBudgetMode(owing(2, { lane: 3, laneTotal: 6 }))).toBe('full');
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

test('an orphan TypeScript file or a file named only by one forces a whole run despite always-run tests', async () => {
  const root = await released();
  await writeFile(
    path.join(root, 'src/orphan.ts'),
    "export const selfRef = 'src/orphan.ts';\n",
  );
  expect(await resolve(root)).toEqual({
    mode: 'full',
    reason: 'src/orphan.ts changed, and no test reaches it',
  });

  // A bare basename mention in another directory does not count as reaching a TypeScript source.
  await writeFile(
    path.join(root, 'test/a.test.ts'),
    "import { a } from '../src/a.ts';\nexport const note = 'orphan.ts';\nexport const subject = a;\n",
  );
  expect(await resolve(root)).toEqual({
    mode: 'full',
    reason: 'src/orphan.ts changed, and no test reaches it',
  });

  // A non-TS file named only by an unreached source still forces a whole run.
  const orphanDataRoot = await released();
  await writeFile(
    path.join(orphanDataRoot, 'src/orphan-reader.ts'),
    "export const fixture = './orphan-data.json';\n",
  );
  await writeFile(path.join(orphanDataRoot, 'src/orphan-data.json'), '{"v":1}\n');
  await git(orphanDataRoot, 'add', '.');
  await git(
    orphanDataRoot,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'add-orphan-data',
  );
  await git(orphanDataRoot, 'tag', 'v1.2.1');
  await writeFile(path.join(orphanDataRoot, 'src/orphan-data.json'), '{"v":2}\n');
  expect(await resolve(orphanDataRoot)).toEqual({
    mode: 'full',
    reason: 'src/orphan-data.json changed, and no test reaches it',
  });
});

test('a TypeScript CLI referenced by resolved string path selects its caller, and always-run imports stay selective', async () => {
  const root = await released();
  await writeFile(path.join(root, 'src/tool-cli.ts'), 'export const tool = 1;\n');
  await writeFile(path.join(root, 'src/root-cli.ts'), 'export const rootCli = 1;\n');
  await writeFile(
    path.join(root, 'src/tree-helper.ts'),
    'export const treeHelper = 1;\n',
  );
  await writeFile(
    path.join(root, 'test/cli.test.ts'),
    [
      "const relativeCli = '../src/tool-cli.ts';",
      "const repoCli = 'src/root-cli.ts';",
      'export const paths = [relativeCli, repoCli];',
    ].join('\n'),
  );
  await writeFile(
    path.join(root, 'structure/tree.test.ts'),
    "import { treeHelper } from '../src/tree-helper.ts';\nexport const reads = treeHelper;\n",
  );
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
    'add-cli-and-always-run-helper',
  );
  await git(root, 'tag', 'v1.2.1');

  // Relative path reference selects the calling test in selective mode.
  await writeFile(path.join(root, 'src/tool-cli.ts'), 'export const tool = 2;\n');
  expect(selected(await resolve(root))).toEqual([
    'structure/tree.test.ts',
    'test/cli.test.ts',
  ]);
  await writeFile(path.join(root, 'src/tool-cli.ts'), 'export const tool = 1;\n');

  // Repo-relative path reference also selects the calling test in selective mode.
  await writeFile(path.join(root, 'src/root-cli.ts'), 'export const rootCli = 2;\n');
  expect(selected(await resolve(root))).toEqual([
    'structure/tree.test.ts',
    'test/cli.test.ts',
  ]);
  await writeFile(path.join(root, 'src/root-cli.ts'), 'export const rootCli = 1;\n');

  // A file imported only by an always-run test stays selective rather than forcing full.
  await writeFile(
    path.join(root, 'src/tree-helper.ts'),
    'export const treeHelper = 2;\n',
  );
  expect(selected(await resolve(root))).toEqual(['structure/tree.test.ts']);
  await writeFile(
    path.join(root, 'src/tree-helper.ts'),
    'export const treeHelper = 1;\n',
  );

  // Normal imported module stays exact selective.
  await writeFile(path.join(root, 'src/b.ts'), 'export const b = 99;\n');
  expect(selected(await resolve(root))).toEqual([
    'structure/tree.test.ts',
    'test/b.test.ts',
  ]);
  await writeFile(path.join(root, 'src/b.ts'), 'export const b = 2;\n');

  // A CLI referenced only by an orphan helper (no test imports it) still forces a whole run.
  await writeFile(path.join(root, 'src/orphan-cli.ts'), 'export const cli = 1;\n');
  await writeFile(
    path.join(root, 'src/unused-helper.ts'),
    "export const entry = './orphan-cli.ts';\n",
  );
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
    'add-orphan-cli-helper',
  );
  await git(root, 'tag', 'v1.2.2');
  await writeFile(path.join(root, 'src/orphan-cli.ts'), 'export const cli = 2;\n');
  expect(await resolve(root)).toEqual({
    mode: 'full',
    reason: 'src/orphan-cli.ts changed, and no test reaches it',
  });
});

test('non-TypeScript files with equal basenames in different directories are linked by path, never by bare basename', async () => {
  const root = await released();
  await mkdir(path.join(root, 'fixtures'), { recursive: true });
  await mkdir(path.join(root, 'production'), { recursive: true });
  await writeFile(path.join(root, 'fixtures/config.json'), '{"env":"fixture"}\n');
  await writeFile(path.join(root, 'production/config.json'), '{"env":"prod"}\n');
  await writeFile(
    path.join(root, 'test/config.test.ts'),
    [
      "import { a } from '../src/a.ts';",
      "export const fixturePath = '../fixtures/config.json';",
      "export const repoFixturePath = 'fixtures/config.json';",
      'export const subject = a;',
    ].join('\n'),
  );
  await writeFile(
    path.join(root, 'test/bare-name.test.ts'),
    "export const bareName = 'config.json';\n",
  );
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
    'add-two-configs',
  );
  await git(root, 'tag', 'v1.2.1');

  /* Negative control: editing production/config.json must NOT match fixtures/config.json or bare 'config.json'. */
  await writeFile(path.join(root, 'production/config.json'), '{"env":"prod-v2"}\n');
  expect(await resolve(root)).toEqual({
    mode: 'full',
    reason: 'production/config.json changed, and no test imports or names it',
  });
  await writeFile(path.join(root, 'production/config.json'), '{"env":"prod"}\n');

  /* Positive control (direct path reference): editing fixtures/config.json selects only test/config.test.ts, not bare-name.test.ts. */
  await writeFile(path.join(root, 'fixtures/config.json'), '{"env":"fixture-v2"}\n');
  expect(selected(await resolve(root))).toEqual([
    'structure/tree.test.ts',
    'test/config.test.ts',
  ]);
  await writeFile(path.join(root, 'fixtures/config.json'), '{"env":"fixture"}\n');

  /* Positive control (TS import): editing src/a.ts selects test/a.test.ts and test/config.test.ts. */
  await writeFile(path.join(root, 'src/a.ts'), 'export const a = 42;\n');
  expect(selected(await resolve(root))).toEqual([
    'structure/tree.test.ts',
    'test/a.test.ts',
    'test/config.test.ts',
  ]);
  await writeFile(
    path.join(root, 'src/a.ts'),
    "import { shared } from './shared.ts';\nexport const a = shared;\n",
  );

  /* Same-directory bare filename without ./ does NOT link; explicit ./ relative path DOES link. */
  await writeFile(
    path.join(root, 'production/bare-reader.ts'),
    "export const bare = 'config.json';\n",
  );
  await writeFile(
    path.join(root, 'test/prod-bare.test.ts'),
    "import { bare } from '../production/bare-reader.ts';\nexport const x = bare;\n",
  );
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
    'add-bare-reader',
  );
  await git(root, 'tag', 'v1.2.2');
  const rulesWithProd: GateSelectionRules = {
    ...rules,
    sources: [...rules.sources, 'production/**/*.ts'],
  };
  await writeFile(path.join(root, 'production/config.json'), '{"env":"prod-v3"}\n');
  expect(
    await resolveGateSelection({ root, rules: rulesWithProd, environment: {} }),
  ).toEqual({
    mode: 'full',
    reason: 'production/config.json changed, and no test imports or names it',
  });
  await writeFile(
    path.join(root, 'production/bare-reader.ts'),
    "export const rel = './config.json';\n",
  );
  await git(root, 'add', 'production/bare-reader.ts');
  await git(
    root,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'use-explicit-relative',
  );
  await git(root, 'tag', 'v1.2.3');
  await writeFile(path.join(root, 'production/config.json'), '{"env":"prod-v4"}\n');
  expect(
    selected(await resolveGateSelection({ root, rules: rulesWithProd, environment: {} })),
  ).toEqual(['structure/tree.test.ts', 'test/prod-bare.test.ts']);
});
