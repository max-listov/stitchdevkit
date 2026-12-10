import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../packages/sdk/src/canonical-json.ts';
import { recordGateFreshnessReceipt } from '../packages/sdk/src/gate-freshness.ts';
import { wholeGateReceiptPathOf } from '../packages/sdk/src/gate-freshness-store.ts';
import {
  GATE_SELECTION_ENVIRONMENT,
  type GateSelection,
  type GateSelectionRules,
  resolveGateSelection,
} from '../scripts/gate-selection.ts';
import {
  explainGateSelection,
  renderGateSelectionExplanation,
} from '../scripts/gate-selection-explain.ts';
import { receiptOwedByRelease } from '../scripts/release/devkit.ts';
import { git } from './fixtures/git.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

/*
 * A program of many waves edits one tree without a release. Counted from the release tag, every run
 * of it owes everything that changed since the tag, and a new minor version in the tree makes every
 * run whole: each wave dearer than the one before. Counted from the last whole green run, a run
 * owes what its edits since that run reach.
 */

const rules: GateSelectionRules = {
  sources: ['src/**/*.ts', 'test/**/*.ts', 'tools/**/*.ts', 'structure/**/*.ts'],
  packageManifest: null,
  alwaysRun: (test) => test.startsWith('structure/'),
  machinery: ['tools/gates.ts'],
  machineryRoots: ['tools/'],
  versioned: ['package.json'],
  nativeLane: ['test/b.test.ts'],
  installedLane: ['test/a.test.ts'],
};

const manifest = (version: string, extra = '') =>
  `{\n  "name": "fixture",\n  "version": "${version}",\n  "private": true${extra}\n}\n`;

/** A checkout released as v1.2.0 whose tree already says 1.3.0, with its own receipt store. */
async function checkout(): Promise<{
  root: string;
  environment: Record<string, string>;
}> {
  const top = await tempRoot('last-green-');
  const root = path.join(top, 'checkout');
  const files: Record<string, string> = {
    'package.json': manifest('1.2.0'),
    'src/a.ts': "import { shared } from './shared.ts';\nexport const a = shared;\n",
    'src/b.ts': 'export const b = 2;\n',
    'src/shared.ts': 'export const shared = 1;\n',
    'test/a.test.ts': "import { a } from '../src/a.ts';\nexport const subject = a;\n",
    'test/b.test.ts': "import { b } from '../src/b.ts';\nexport const subject = b;\n",
    'structure/tree.test.ts': 'export const reads = "the tree";\n',
    'tools/gates.ts': "import './helper.ts';\n",
    'tools/helper.ts': 'export const helper = 1;\n',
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
  await writeFile(path.join(root, 'package.json'), manifest('1.3.0'));
  const state = path.join(top, 'state');
  return { root, environment: { XDG_STATE_HOME: state, HOME: state } };
}

const wholeRun = (root: string, environment: Record<string, string>) =>
  recordGateFreshnessReceipt({ root, mode: 'full', environment });

const selective = (selection: GateSelection) => {
  if (selection.mode !== 'selective') throw new Error(`whole run: ${selection.reason}`);
  return selection;
};

test('after a whole green run, a run owes what its edit reaches, though the tree is a new minor version', async () => {
  const { root, environment } = await checkout();
  const before = await resolveGateSelection({ root, rules, environment });
  const { receiptPath } = await wholeRun(root, environment);
  expect(before).toEqual({
    mode: 'full',
    reason: `a new minor version is proven whole (v1.2.0 was the last release); no whole green run is recorded (${wholeGateReceiptPathOf(receiptPath)})`,
  });
  const unchanged = selective(await resolveGateSelection({ root, rules, environment }));
  expect(unchanged.suite).toEqual(['structure/tree.test.ts']);
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = 3;\n');
  const after = selective(await resolveGateSelection({ root, rules, environment }));
  expect(after.changed).toEqual(['src/shared.ts']);
  expect(after.suite).toEqual(['structure/tree.test.ts', 'test/a.test.ts']);
  expect(after.source).toMatchObject({ kind: 'last-whole-run' });
  expect(after.base).toStartWith('the last whole green run (');

  /* The explanation is the same decision, as data and as lines. */
  const explanation = explainGateSelection(after, rules);
  expect(JSON.parse(JSON.stringify(explanation))).toMatchObject({
    base: { kind: 'last-whole-run' },
    changed: 1,
    selected: 2,
    total: 3,
  });
  expect(explanation.wholeIf).toContain('DEVKIT_GATE_SELECTION=full');
  const lines = renderGateSelectionExplanation(explanation).split('\n');
  expect(lines[0]).toBe(
    `→ gate selection: 2 test file(s), 0 of the native lane, 1 of the installed lane — 1 file(s) changed since ${after.base}; a release of a new minor version runs them all`,
  );
  expect(lines).toContain('  changed since the base: 1 file(s)');
  expect(lines).toContain('  selected: 2 of 3 test files');
});

test('a selective run is never the base: the next run still counts from the whole one', async () => {
  const { root, environment } = await checkout();
  await wholeRun(root, environment);
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = 3;\n');
  const { receiptPath } = await recordGateFreshnessReceipt({
    root,
    mode: 'selective',
    environment,
  });
  expect(JSON.parse(await readFile(receiptPath, 'utf8')).mode).toBe('selective');
  await writeFile(path.join(root, 'src/b.ts'), 'export const b = 5;\n');
  const next = selective(await resolveGateSelection({ root, rules, environment }));
  expect(next.changed).toEqual(['src/b.ts', 'src/shared.ts']);
  expect(next.suite).toEqual([
    'structure/tree.test.ts',
    'test/a.test.ts',
    'test/b.test.ts',
  ]);

  /* With only a selective run recorded there is no base, and the release tag decides. */
  const other = await checkout();
  await recordGateFreshnessReceipt({
    root: other.root,
    mode: 'selective',
    environment: other.environment,
  });
  const tagged = await resolveGateSelection({
    root: other.root,
    rules,
    environment: other.environment,
  });
  expect(tagged.mode).toBe('full');
  expect(tagged.reason).toStartWith(
    'a new minor version is proven whole (v1.2.0 was the last release); no whole green run is recorded',
  );
});

test('a base that cannot be trusted is refused by name, and the run is whole', async () => {
  const refusedWith = async (
    spoil: (wholePath: string, root: string) => Promise<void>,
  ): Promise<string> => {
    const { root, environment } = await checkout();
    const { receiptPath } = await wholeRun(root, environment);
    await spoil(wholeGateReceiptPathOf(receiptPath), root);
    const selection = await resolveGateSelection({ root, rules, environment });
    if (selection.mode !== 'full') throw new Error('a spoiled base was selected from');
    return selection.reason;
  };
  const rewritten = async (
    file: string,
    change: (body: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const { receiptDigest: _, ...body } = JSON.parse(await readFile(file, 'utf8'));
    const next = change(body);
    await writeFile(
      file,
      JSON.stringify({ ...next, receiptDigest: canonicalDigest(next) }),
    );
  };
  expect(
    await refusedWith((file) =>
      rewritten(file, (body) => ({ ...body, root: '/elsewhere/checkout' })),
    ),
  ).toMatch(
    /^the last whole green run is not a base: its receipt belongs to \/elsewhere\/checkout, not .*\/checkout \(.*\.whole\.json\)$/,
  );
  expect(
    await refusedWith((file) =>
      rewritten(file, (body) => ({ ...body, schema: 'gate-freshness-receipt/v0' })),
    ),
  ).toMatch(
    /^the last whole green run is not a base: its receipt is not one this version reads: schema: [^[\n]+ \(.*\.whole\.json\)$/,
  );
  expect(
    await refusedWith(async (file) => {
      const text = await readFile(file, 'utf8');
      await writeFile(file, text.replace('"mode": "full"', '"mode": "selective"'));
    }),
  ).toStartWith(
    'the last whole green run is not a base: its receipt is not one this version reads: receipt digest mismatch',
  );
  expect(
    await refusedWith((file) =>
      rewritten(file, (body) => ({ ...body, mode: 'selective' })),
    ),
  ).toStartWith(
    'the last whole green run is not a base: its receipt records a selective run, not a whole one',
  );
  expect(
    await refusedWith(async (file) => {
      await Bun.file(file).delete();
      await mkdir(file);
    }),
  ).toStartWith('the last whole green run is not a base: its receipt cannot be read: ');
});

test('a change to the gate machinery or a manifest since the base makes the run whole; a version line does not', async () => {
  const machinery = await checkout();
  await wholeRun(machinery.root, machinery.environment);
  await writeFile(
    path.join(machinery.root, 'tools/helper.ts'),
    'export const helper = 2;\n',
  );
  expect(
    await resolveGateSelection({
      root: machinery.root,
      rules,
      environment: machinery.environment,
    }),
  ).toEqual({ mode: 'full', reason: 'tools/helper.ts is part of the gate machinery' });

  /* The base's commit holds the manifest as it was proved only after it is committed there. */
  const versioned = await checkout();
  await git(
    versioned.root,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-am',
    '1.3.0',
  );
  await wholeRun(versioned.root, versioned.environment);
  await writeFile(path.join(versioned.root, 'package.json'), manifest('1.3.1'));
  expect(
    selective(
      await resolveGateSelection({
        root: versioned.root,
        rules,
        environment: versioned.environment,
      }),
    ).changed,
  ).toEqual(['package.json']);
  await writeFile(
    path.join(versioned.root, 'package.json'),
    manifest('1.3.1', ',\n  "type": "module"'),
  );
  expect(
    await resolveGateSelection({
      root: versioned.root,
      rules,
      environment: versioned.environment,
    }),
  ).toEqual({ mode: 'full', reason: 'package.json changed in more than its version' });

  /* A manifest whose proved content no commit holds cannot be read as it was: the run is whole. */
  const uncommitted = await checkout();
  await wholeRun(uncommitted.root, uncommitted.environment);
  await writeFile(path.join(uncommitted.root, 'package.json'), manifest('1.3.1'));
  expect(
    await resolveGateSelection({
      root: uncommitted.root,
      rules,
      environment: uncommitted.environment,
    }),
  ).toEqual({ mode: 'full', reason: 'package.json changed in more than its version' });
});

test("a release's gate counts from its tag, and a new minor version owes a whole receipt", async () => {
  const { root, environment } = await checkout();
  await wholeRun(root, environment);
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = 3;\n');
  const release = { ...environment, [GATE_SELECTION_ENVIRONMENT]: 'release' };
  expect(await resolveGateSelection({ root, rules, environment: release })).toEqual({
    mode: 'full',
    reason: 'a new minor version is proven whole (v1.2.0 was the last release)',
  });
  /* A selective receipt of this very tree does not prove a new minor version to the release. */
  await recordGateFreshnessReceipt({ root, mode: 'selective', environment });
  expect(await receiptOwedByRelease(root, environment)).toMatchObject({
    status: 'stale',
    reason: 'last recorded gate was selective, not full',
  });
  await wholeRun(root, environment);
  expect(await receiptOwedByRelease(root, environment)).toMatchObject({
    status: 'fresh',
  });

  /* A patch: the release selects from its tag, and a selective receipt proves it. */
  await writeFile(path.join(root, 'package.json'), manifest('1.2.1'));
  const patch = selective(
    await resolveGateSelection({ root, rules, environment: release }),
  );
  expect(patch.source).toEqual({ kind: 'release-tag', tag: 'v1.2.0' });
  expect(patch.changed).toEqual(['package.json', 'src/shared.ts']);
  await recordGateFreshnessReceipt({ root, mode: 'selective', environment });
  expect(await receiptOwedByRelease(root, environment)).toMatchObject({
    status: 'fresh',
  });
});
