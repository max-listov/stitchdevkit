import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../packages/sdk/src/canonical-json.ts';
import { commandText, runFiniteCommand } from '../packages/sdk/src/command.ts';
import {
  type LastWholeGate,
  readLastWholeGate,
} from '../packages/sdk/src/gate-freshness-base.ts';

/**
 * Which tests a gate run owes, decided from what changed since the last whole green run of the
 * checkout, or since the last release where none is recorded.
 *
 * A release ran every test of the repository, whatever it changed: twelve minutes of gates for a
 * patch of two files, and twelve more after a red run. Measured over eight consecutive releases,
 * the tests whose imports reach a changed file were 1–19% of the suite's work for the patches and
 * 51–74% for the minor versions. So a patch runs the tests its change can reach and a minor
 * version runs them all: every test of the repository is proven whole at each minor version, and
 * between two of them a test is run when a file it reads has changed since the release before.
 *
 * A working run counts from the last whole green run of this checkout (its receipt,
 * `gate-freshness-base.ts`): that run proved every test on the files it names, so a tree edited for
 * many runs without a release owes only what its edits since that run reach. A release counts from
 * its tag (`DEVKIT_GATE_SELECTION=release`), and there a new minor version runs every test.
 *
 * The selection is refused, and the run is whole, wherever it could not be trusted: a recorded base
 * that cannot be trusted (another checkout's, a format this version does not read, unreadable), no
 * base at all, a release of a new minor or major version, a changed file no rule here can place, a
 * change to the gate machinery itself, a manifest or lockfile that changed more than its version. A test
 * reads a file either by importing it or by naming it, so a changed file nothing imports selects
 * the tests that name it; a document nothing names is judged by the documentation stages, which
 * always run; anything else nothing names makes the run whole.
 */
const GateSelectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('full'), reason: z.string().min(1) }),
  z.object({
    mode: z.literal('selective'),
    reason: z.string().min(1),
    /** What the change is counted from, as the lines of a run name it. */
    base: z.string().min(1),
    source: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('release-tag'), tag: z.string().min(1) }),
      z.object({
        kind: z.literal('last-whole-run'),
        receiptPath: z.string().min(1),
        recordedAt: z.string().min(1),
        worktreeFingerprint: z.string().min(1),
      }),
    ]),
    changed: z.array(z.string()),
    /** Test files of the suite, repository-relative. */
    suite: z.array(z.string()),
    /** How many test files the repository holds: what `suite` is a share of. */
    total: z.number().int().positive(),
    /** Files of the native lane among them. */
    native: z.array(z.string()),
    /** How many files the native lane holds: what `native` is a share of. */
    nativeTotal: z.number().int().nonnegative().optional(),
    /** Source paths of the tests the installed lane replays among them. */
    lane: z.array(z.string()),
    /** How many files the installed lane holds: what `lane` is a share of. */
    laneTotal: z.number().int().nonnegative().optional(),
  }),
]);
export type GateSelection = z.infer<typeof GateSelectionSchema>;

/** Where a gate run tells its stages what they owe; absent means everything. */
export const GATE_SELECTION_FILE_ENVIRONMENT = 'DEVKIT_GATE_SELECTION_FILE';
/**
 * `full` makes the run whole whatever changed; `release` counts from the newest release tag, as the
 * gate a release runs does, so a new minor version is whole there.
 */
export const GATE_SELECTION_ENVIRONMENT = 'DEVKIT_GATE_SELECTION';

export interface GateSelectionRules {
  /** Globs of the files whose imports are followed. */
  sources: readonly string[];
  /** The manifest whose `exports` resolve an import of the package by its name. */
  packageManifest: string | null;
  /** Tests that run whatever changed: the ones that read the tree or the packed archive. */
  alwaysRun: (test: string, closure: ReadonlySet<string>) => boolean;
  /** Entry points of the gate machinery; a change inside their closure under `machineryRoots` makes the run whole. */
  machinery: readonly string[];
  machineryRoots: readonly string[];
  /** Files where only the version line may change without making the run whole. */
  versioned: readonly string[];
  nativeLane: readonly string[];
  installedLane: readonly string[];
  /**
   * Trees in another language that one TypeScript file builds or reads as a whole: a change under
   * `prefix` is a change to `readBy`, so the tests that reach that file are the ones it owes.
   */
  sourceTrees?: ReadonlyArray<{ prefix: string; readBy: string }>;
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  const result = await runFiniteCommand({
    argv: ['git', ...args],
    cwd,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  return result.exitCode === 0 ? commandText(result, 'stdout', { trim: false }) : null;
}

const VERSION_LINE = /^[+-]\s*"version": "\d+\.\d+\.\d+",?$/;

/** Whether the file differs from the commit `base` in its version lines alone. */
async function versionOnly(root: string, base: string, file: string): Promise<boolean> {
  const diff = await git(root, ['diff', '-U0', base, '--', file]);
  if (diff === null) return false;
  const lines = diff
    .split('\n')
    .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---) /.test(line));
  return lines.length > 0 && lines.every((line) => VERSION_LINE.test(line));
}

interface ImportGraph {
  files: Set<string>;
  imports: Map<string, string[]>;
  text: Map<string, string>;
}

async function readImportGraph(
  root: string,
  rules: GateSelectionRules,
): Promise<ImportGraph> {
  const files = new Set<string>();
  for (const pattern of rules.sources)
    for await (const file of new Bun.Glob(pattern).scan({ cwd: root }))
      if (!file.split('/').includes('node_modules')) files.add(file);
  const exported = new Map<string, string>();
  if (rules.packageManifest !== null) {
    const manifest = z
      .object({ name: z.string(), exports: z.record(z.string(), z.unknown()) })
      .parse(JSON.parse(await readFile(path.join(root, rules.packageManifest), 'utf8')));
    for (const [subpath, target] of Object.entries(manifest.exports))
      if (typeof target === 'string')
        exported.set(
          path.posix.join(manifest.name, subpath),
          path.posix.join(path.posix.dirname(rules.packageManifest), target),
        );
  }
  /* A generic arrow function of a `.ts` file reads as an element under the `tsx` loader. */
  const scanners = {
    ts: new Bun.Transpiler({ loader: 'ts' }),
    tsx: new Bun.Transpiler({ loader: 'tsx' }),
  };
  const imports = new Map<string, string[]>();
  const text = new Map<string, string>();
  for (const file of files) {
    const source = await readFile(path.join(root, file), 'utf8');
    text.set(file, source);
    const targets: string[] = [];
    /* A script's interpreter line is not TypeScript; the scanner reads the rest. */
    for (const { path: specifier } of scanners[
      file.endsWith('.tsx') ? 'tsx' : 'ts'
    ].scanImports(source.replace(/^#![^\n]*/, ''))) {
      const target = specifier.startsWith('.')
        ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
        : exported.get(specifier);
      if (target !== undefined) targets.push(target);
    }
    imports.set(file, targets);
  }
  return { files, imports, text };
}

function closureOf(graph: ImportGraph, start: string): Set<string> {
  const seen = new Set([start]);
  const pending = [start];
  for (let file = pending.pop(); file !== undefined; file = pending.pop())
    for (const next of graph.imports.get(file) ?? [])
      if (!seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
  return seen;
}

const parseVersion = (text: string): [number, number] | null => {
  const match = /^v?(\d+)\.(\d+)\.\d+$/.exec(text.trim());
  return match ? [Number(match[1]), Number(match[2])] : null;
};

const IS_TYPESCRIPT_SOURCE = /\.tsx?$/;
const QUOTED_LITERAL = /'([^'\r\n]+)'|"([^"\r\n]+)"|`([^`\r\n]+)`/g;

function referencesFileByPath(reader: string, source: string, target: string): boolean {
  if (reader === target) return false;
  const readerDir = path.posix.dirname(reader);
  for (const match of source.matchAll(QUOTED_LITERAL)) {
    const literal = match[1] ?? match[2] ?? match[3];
    if (!literal || literal.startsWith('/') || literal.includes('${')) continue;
    if (literal.startsWith('./') || literal.startsWith('../')) {
      if (path.posix.normalize(path.posix.join(readerDir, literal)) === target)
        return true;
      continue;
    }
    if (path.posix.normalize(literal) === target) return true;
    if (
      literal.includes('/') &&
      path.posix.normalize(path.posix.join(readerDir, literal)) === target
    )
      return true;
  }
  return false;
}

/** The newest release tag HEAD descends from, with the versions it and the tree declare. */
export async function releaseComparison(
  root: string,
): Promise<{ tag: string; newMinor: boolean } | { refusal: string }> {
  const tag = (
    await git(root, ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', 'HEAD'])
  )?.trim();
  if (!tag) return { refusal: 'no release tag to compare with' };
  const released = parseVersion(tag);
  const declared = parseVersion(
    z
      .object({ version: z.string() })
      .parse(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))).version,
  );
  if (!released || !declared)
    return { refusal: `the version of ${tag} or of the tree is unreadable` };
  return {
    tag,
    newMinor: released[0] !== declared[0] || released[1] !== declared[1],
  };
}

/** What a selection counts from: the files changed since it, and how to read a manifest as it was. */
interface SelectionBase {
  label: string;
  source: Extract<GateSelection, { mode: 'selective' }>['source'];
  changed: readonly string[];
  versionOnly: (file: string) => Promise<boolean>;
}

/** The base of a working run, or the refusal that makes the run whole, or `null` for none recorded. */
async function lastWholeRunBase(
  root: string,
  lastWhole: LastWholeGate,
): Promise<SelectionBase | { refusal: string } | null> {
  if (lastWhole.status === 'none') return null;
  if (lastWhole.status === 'refused')
    return {
      refusal: `the last whole green run is not a base: ${lastWhole.reason} (${lastWhole.receiptPath})`,
    };
  const { headCommit, files } = lastWhole;
  return {
    label: `the last whole green run (${lastWhole.recordedAt})`,
    source: {
      kind: 'last-whole-run',
      receiptPath: lastWhole.receiptPath,
      recordedAt: lastWhole.recordedAt,
      worktreeFingerprint: lastWhole.worktreeFingerprint,
    },
    changed: lastWhole.changed,
    /* The base names content, not a commit: its commit counts only where it held that content. */
    versionOnly: async (file) => {
      const proved = files[file];
      if (headCommit === null || proved === undefined) return false;
      const then = await git(root, ['show', `${headCommit}:${file}`]);
      return (
        then !== null &&
        sha256Hex(then) === proved.sha256 &&
        (await versionOnly(root, headCommit, file))
      );
    },
  };
}

/** The release tag as the base, or the refusal that makes the run whole. */
async function releaseTagBase(
  root: string,
  asRelease: boolean,
  unrecorded: string | null,
): Promise<SelectionBase | { refusal: string }> {
  const since = unrecorded === null ? '' : `; ${unrecorded}`;
  const release = await releaseComparison(root);
  if ('refusal' in release) return { refusal: `${release.refusal}${since}` };
  const { tag } = release;
  if (release.newMinor)
    return {
      refusal: `a new minor version is proven whole (${tag} was the last release)${asRelease ? '' : since}`,
    };
  const tracked = await git(root, ['diff', '--name-only', '-z', tag]);
  const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (tracked === null || untracked === null)
    return { refusal: `the changes since ${tag} could not be read` };
  return {
    label: tag,
    source: { kind: 'release-tag', tag },
    changed: [...new Set(`${tracked}${untracked}`.split('\0').filter(Boolean))].sort(),
    versionOnly: (file) => versionOnly(root, tag, file),
  };
}

/**
 * Decide what a gate run of the tree owes of the tree at `root`: its working files against the last
 * whole green run of the checkout, or against the newest release tag HEAD descends from when none
 * is recorded or the run is a release's.
 */
export async function resolveGateSelection(input: {
  root: string;
  rules: GateSelectionRules;
  environment?: Readonly<Record<string, string | undefined>>;
  /** The last whole green run; a test names its own store through `environment` instead. */
  lastWholeGate?: (root: string) => Promise<LastWholeGate>;
}): Promise<GateSelection> {
  const { root, rules } = input;
  const environment = input.environment ?? Bun.env;
  const full = (reason: string): GateSelection => ({ mode: 'full', reason });
  const asked = environment[GATE_SELECTION_ENVIRONMENT];
  if (asked === 'full')
    return full(`${GATE_SELECTION_ENVIRONMENT}=full asks for the whole run`);
  const asRelease = asked === 'release';
  let unrecorded: string | null = null;
  let base: SelectionBase | { refusal: string } | null = null;
  if (!asRelease) {
    const lastWhole = await (
      input.lastWholeGate ?? ((at) => readLastWholeGate({ root: at, environment }))
    )(root);
    if (lastWhole.status === 'none') unrecorded = lastWhole.reason;
    base = await lastWholeRunBase(root, lastWhole);
  }
  base ??= await releaseTagBase(root, asRelease, unrecorded);
  if ('refusal' in base) return full(base.refusal);
  return selectFrom(root, rules, base);
}

/** The tests owed by what changed since `base`, or the reason the run is whole. */
async function selectFrom(
  root: string,
  rules: GateSelectionRules,
  base: SelectionBase,
): Promise<GateSelection> {
  const full = (reason: string): GateSelection => ({ mode: 'full', reason });
  const { changed } = base;
  let graph: ImportGraph;
  try {
    graph = await readImportGraph(root, rules);
  } catch (error) {
    return full(
      `the imports of the tree could not be read: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    );
  }
  /* What the selection treats as changed: each changed file and the readers referencing it. */
  const touched = new Set<string>();
  const imported = new Set([...graph.imports.values()].flat());
  const trackedChanges: Array<{ file: string; targets: Set<string> }> = [];
  for (const file of changed) {
    if (rules.versioned.includes(file)) {
      if (await base.versionOnly(file)) continue;
      return full(`${file} changed in more than its version`);
    }
    const targets = new Set<string>();
    if (IS_TYPESCRIPT_SOURCE.test(file)) {
      targets.add(file);
      for (const [reader, source] of graph.text) {
        if (graph.imports.get(reader)?.includes(file)) continue;
        if (referencesFileByPath(reader, source, file)) targets.add(reader);
      }
    } else {
      if (graph.files.has(file) || imported.has(file)) targets.add(file);
      for (const tree of rules.sourceTrees ?? [])
        if (file.startsWith(tree.prefix)) targets.add(tree.readBy);
      for (const [reader, source] of graph.text) {
        if (referencesFileByPath(reader, source, file)) targets.add(reader);
      }
      if (targets.size === 0) {
        if (file.endsWith('.md')) continue;
        return full(`${file} changed, and no test imports or names it`);
      }
    }
    for (const target of targets) touched.add(target);
    trackedChanges.push({ file, targets });
  }
  for (const entry of rules.machinery)
    for (const file of closureOf(graph, entry))
      if (
        touched.has(file) &&
        rules.machineryRoots.some((prefix) => file.startsWith(prefix))
      )
        return full(`${file} is part of the gate machinery`);
  const tests = [...graph.files].filter((file) => file.endsWith('.test.ts')).sort();
  const testClosures = new Map<string, Set<string>>();
  for (const test of tests) testClosures.set(test, closureOf(graph, test));
  const reachedTests = new Set<string>();
  for (const { file, targets } of trackedChanges) {
    let reached = false;
    for (const [test, closure] of testClosures) {
      if ([...targets].some((target) => closure.has(target))) {
        reached = true;
        reachedTests.add(test);
      }
    }
    if (!reached && !file.endsWith('.md'))
      return full(`${file} changed, and no test reaches it`);
  }
  const suite: string[] = [];
  for (const test of tests) {
    const closure = testClosures.get(test);
    if ((closure && rules.alwaysRun(test, closure)) || reachedTests.has(test))
      suite.push(test);
  }
  const selected = new Set(suite);
  return {
    mode: 'selective',
    reason: `${changed.length} file(s) changed since ${base.label}`,
    base: base.label,
    source: base.source,
    changed: [...changed],
    suite,
    total: tests.length,
    native: rules.nativeLane.filter((file) => selected.has(file)),
    nativeTotal: rules.nativeLane.length,
    lane: rules.installedLane.filter((file) => selected.has(file)),
    laneTotal: rules.installedLane.length,
  };
}

/** The selection this stage was handed by the gate run it belongs to; a stage run alone owes everything. */
export async function readGateSelection(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<GateSelection> {
  const file = environment[GATE_SELECTION_FILE_ENVIRONMENT];
  if (!file)
    return { mode: 'full', reason: 'the stage runs outside a gate run that selects' };
  return GateSelectionSchema.parse(JSON.parse(await readFile(file, 'utf8')));
}

/** The selection as the line a gate run prints before its stages. */
export function describeGateSelection(scope: GateSelection): string {
  return scope.mode === 'full'
    ? `→ gate selection: every test — ${scope.reason}`
    : `→ gate selection: ${scope.suite.length} test file(s), ${scope.native.length} of the native lane, ${scope.lane.length} of the installed lane — ${scope.reason}; ${scope.source.kind === 'release-tag' ? 'a minor version runs them all' : 'a release of a new minor version runs them all'}`;
}
