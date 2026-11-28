import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { moduleSpecifiers } from '../../src/module-specifiers.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });

/**
 * Two reviews in a row found the same defect: a mechanism written, covered by
 * tests, and called by nothing the engine runs.
 *
 * The first round named `assignStandRoot`, `reserveStandPort`, `withStandRoute`
 * and `retireStand`. They were fixed by hand, by putting one of them on the
 * canonical path. The second round named `nodeBindingEnvironment`,
 * `managedApplicationStateProbe`, `deploymentProfileOfEnvironment` and
 * the development run declaration — the same defect, in new places, because the fix was a
 * repair and not a rule.
 *
 * Nothing catches it on its own: the test for such a function is green, its
 * coverage is high, and every gate agrees. The only reader who notices is a
 * person reading the whole program, which means the third round finds it a
 * third time.
 *
 * The tempting gate — "flag every export no other source file calls" — was
 * tried and rejected: 152 of this package's 508 exported functions match, and
 * most are honest consumer surface, CLI entry points and adapters. A gate whose
 * output is mostly noise teaches people to add entries to its allowlist rather
 * than to think, which is worse than no gate.
 *
 * So the gate reads the *claim* instead of guessing at intent. A mechanism said
 * to be on the canonical path is written down here, and this walks the real
 * import graph from the entry point to check that something reachable actually
 * calls it. The claim is cheap to make and now impossible to make falsely: the
 * cost of adding a line is exactly the cost of keeping it true.
 */
interface CanonicalClaim {
  /** The exported symbol that claims to run when a release runs. */
  symbol: string;
  /** Why it is on the path, in the words a failure should print. */
  claim: string;
}

const RELEASE_SOURCE = path.join(import.meta.dir, '../src');
const REPOSITORY_ROOT = path.resolve(devkitPackageRoot, '../..');

/**
 * What runs when a release runs.
 *
 * Every line here was put on the canonical path by a remediation that had first
 * to discover it was not on it. The list is the memory of that.
 */
const RELEASE_PATH: readonly CanonicalClaim[] = [
  {
    symbol: 'resolveNodeBinding',
    claim: 'the node binds before the release does anything',
  },
  {
    symbol: 'nodeBindingEnvironment',
    claim: 'the port the node issued is the value the role receives',
  },
  {
    symbol: 'installActivationRoutes',
    claim: 'the route is part of the release transaction, not a later step',
  },
  {
    symbol: 'restoreActivationRoutes',
    claim: 'a rollback puts back the nginx bytes the candidate replaced',
  },
  {
    symbol: 'adoptReleaseArtifact',
    claim: 'arrived bytes replace the build instead of a second build',
  },
  {
    symbol: 'judgeArtifactGateReceipt',
    claim: 'an adopted artifact proves gates ran on it somewhere',
  },
  {
    symbol: 'assertDeclaredBuildInputs',
    claim: 'a build receives no input it did not declare',
  },
  {
    symbol: 'assertDeclaredEnvironmentIsRead',
    claim: 'a declared port name appears in the bytes that will run',
  },
  {
    symbol: 'assertDeclaredBuildData',
    claim: 'data read during the build is declared and pinned',
  },
  {
    symbol: 'pinBuildDataSnapshot',
    claim: 'the pinned digest covers exactly what the build can read',
  },
  {
    symbol: 'computeReleaseIdentity',
    claim: 'the release names its source and its declared inputs',
  },
  {
    symbol: 'managedApplicationStateReleaseProbe',
    claim: 'a role with no listener is judged by the shared evaluator',
  },
  {
    symbol: 'bindDeploymentPlacement',
    claim: 'admission checks the root and all ports under their ownership locks',
  },
  {
    symbol: 'decideDeploymentPort',
    claim: 'the registry is the authority on which port a deployment holds',
  },
  {
    symbol: 'assignDeploymentRootUnderLock',
    claim: 'the node owns the runtime root it issued',
  },
  {
    symbol: 'resolveProjectDeploymentStart',
    claim: 'what a deployment starts is decided by its profile, in one place',
  },
  {
    symbol: 'partitionReleaseGates',
    claim: 'a gate that reads the database runs after the database is prepared',
  },
  {
    symbol: 'seedInitialRelease',
    claim: 'whether to seed is asked of the database, not of the release list',
  },
  {
    symbol: 'issueDeploymentDatabase',
    claim: 'an ephemeral deployment gets a database of its own, not production',
  },
  {
    symbol: 'expirePreviewReservations',
    claim: 'a declared time to live is honoured by something that runs',
  },
  {
    symbol: 'collectDeploymentDatabaseDebt',
    claim: 'a database a previous run could not drop is collected by the next',
  },
  {
    symbol: 'releaseBindingFor',
    claim: 'every stage builds its environment the one way, from the binding',
  },
];

/** What runs when this repository runs its own gates. */
const GATE_RUN_PATH: readonly CanonicalClaim[] = [
  {
    symbol: 'nodeRunEnvelope',
    claim: 'a run is held to the budget this node declares',
  },
  {
    symbol: 'nodeRunAdmission',
    claim: 'a run takes one of the places this node admits',
  },
  {
    symbol: 'withRunScratch',
    claim: 'a run owns one scratch directory and reaps it on every outcome',
  },
  {
    symbol: 'stopRunEnvelopeScope',
    claim: 'an overrun stops the whole unit, not the process the script holds',
  },
  {
    symbol: 'watchCeiling',
    claim: 'a run past its scratch ceiling is stopped while still running',
  },
];

/**
 * Where a release begins, and it is two places rather than one.
 *
 * `engine/release.ts` is the half that runs. The other half is the definition
 * that produces the project it runs *on*: a probe wired into `project.probes`
 * by `defineManagedApplicationRelease` is executed by the engine without the
 * engine importing a line of it, because it arrives as data.
 *
 * Naming only the engine would call such a mechanism unreached while it runs on
 * every release, and a gate that cries wolf is uninstalled. Naming only the
 * definition would miss everything the engine calls directly. Both, then — and
 * the limit is stated rather than discovered: this walk follows imports, so a
 * mechanism reaching the path through some *third* kind of declaration is
 * invisible to it and must not be claimed here.
 */
const RELEASE_ENTRIES = [
  path.join(RELEASE_SOURCE, 'engine/release.ts'),
  path.join(RELEASE_SOURCE, 'managed-application/managed-application-release.ts'),
];

/**
 * Every module reachable through this repository's relative imports and package exports.
 *
 * The gate imports its own package through public subpaths. Those resolve through
 * the actual manifest; third-party package boundaries still stop the walk.
 */
async function reachableModules(entries: readonly string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || seen.has(file)) continue;
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text === null) continue;
    seen.add(file);
    for (const edge of moduleSpecifiers(file, text)) {
      if (edge.typeOnly) continue;
      const specifier = edge.value;
      if (
        !specifier.startsWith('.') &&
        specifier !== 'stitchdevkit' &&
        !specifier.startsWith('stitchdevkit/')
      )
        continue;
      // The runtime's own resolver reads the specifier, so a spelling it accepts is followed.
      const resolved = Bun.resolveSync(specifier, path.dirname(file));
      if (resolved.endsWith('.ts')) queue.push(resolved);
    }
  }
  return seen;
}

/**
 * A module reduced to the code that runs, so a name in it means a use of it.
 *
 * The gate used to test `\bsymbol\b` against the file. That matches an import,
 * a type annotation, a word in a comment and a name inside a string — so a
 * mechanism could stop being called, stay imported, and keep the gate green.
 * Which is precisely the defect the gate exists to catch: the ordinary way a
 * function falls off the path is that its call goes and its import stays.
 *
 * Bun's transpiler does the part that needs a parser. Transforming TypeScript
 * to JavaScript erases every type position — annotations, `typeof` in a type,
 * interfaces, type-only imports — and drops comments. What it deliberately
 * keeps is the value import, so those are removed here, together with re-export
 * clauses and the contents of string and template literals.
 *
 * What is left is the executable text of the module. A name in it is a use of
 * the value: a call, a method call, or the function itself passed somewhere.
 */
const TRANSPILER = new Bun.Transpiler({ loader: 'ts' });

function executableText(source: string): string {
  const js = TRANSPILER.transformSync(source);
  return withoutLiterals(
    js
      .replace(/import\s+[^;]*?from\s*['"`][^'"`]*['"`];?/gs, ' ')
      .replace(/import\s*['"`][^'"`]*['"`];?/g, ' ')
      .replace(/export\s*\{[^}]*\}\s*(?:from\s*['"`][^'"`]*['"`])?;?/gs, ' '),
  );
}

/**
 * Blank the inside of every quoted literal.
 *
 * A message that names a function is a message, not a call — and error strings
 * in this codebase name functions often. Written as a scanner rather than a
 * regex because escapes and nesting are exactly what a regex gets wrong here.
 */
function withoutLiterals(source: string): string {
  let out = '';
  let quote: string | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quote === null) {
      if (character === "'" || character === '"' || character === '`') quote = character;
      out += character;
      continue;
    }
    if (character === '\\') {
      index += 1;
      continue;
    }
    if (character === quote) {
      quote = null;
      out += character;
      continue;
    }
    /* Newlines are kept so that line-anchored patterns still see line starts. */
    if (character === '\n') out += character;
  }
  return out;
}

/**
 * Whether something reachable uses it — not merely whether it exists.
 *
 * Three shapes of *definition* are removed before the search, because a
 * mechanism that only defines itself is the shape of the defect:
 * `nodeBindingEnvironment` lived in a module the engine imports, and no line of
 * the engine ever called it. Two of them are declarations; the third is an
 * object method, which is how `watchCeiling` is written.
 */
function definitionless(source: string, symbol: string): string {
  return source
    .replace(
      new RegExp(
        `(?:export\\s+)?(?:async\\s+)?(?:function|const|let|var)\\s+${symbol}\\b`,
        'g',
      ),
      ' ',
    )
    .replace(new RegExp(`^\\s*(?:async\\s+)?${symbol}\\s*\\(`, 'gm'), ' ')
    .replace(new RegExp(`(?<![.\\w$])${symbol}\\s*:`, 'g'), ' ');
}

async function calledFromReachable(
  symbol: string,
  reachable: ReadonlySet<string>,
): Promise<boolean> {
  const pattern = new RegExp(`(?<![\\w$])${symbol}(?![\\w$])`);
  for (const file of reachable) {
    /*
     * A barrel is a list of names, not a caller. Counting `index.ts` would make
     * "it is exported" and "it runs" the same statement, which is the confusion
     * this whole gate exists to end.
     */
    if (path.basename(file) === 'index.ts') continue;
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text === null) continue;
    if (pattern.test(definitionless(executableText(text), symbol))) return true;
  }
  return false;
}

describe('a mechanism that claims to be on the canonical path is on it', () => {
  test('everything the release path claims is reached from runRelease', async () => {
    const reachable = await reachableModules(RELEASE_ENTRIES);
    /* The walk found the program, not three files: a wrong walk proves nothing. */
    expect(reachable.size).toBeGreaterThan(50);

    const unreached: string[] = [];
    for (const entry of RELEASE_PATH) {
      if (!(await calledFromReachable(entry.symbol, reachable))) {
        unreached.push(`${entry.symbol}: ${entry.claim}`);
      }
    }
    expect(unreached).toEqual([]);
  });

  test('everything the gate run claims is reached from the gate script', async () => {
    const gateScript = path.join(REPOSITORY_ROOT, 'scripts/coverage-floor.ts');
    const reachable = await reachableModules([gateScript]);
    expect(reachable.has(gateScript)).toBe(true);
    expect(reachable.size).toBeGreaterThan(50);

    const unreached: string[] = [];
    for (const entry of GATE_RUN_PATH) {
      if (!(await calledFromReachable(entry.symbol, reachable))) {
        unreached.push(`${entry.symbol}: ${entry.claim}`);
      }
    }
    expect(unreached).toEqual([]);
  });

  /**
   * The gate has to be able to fail, or it is a comment.
   *
   * A name nothing calls must come back unreached; otherwise the two tests
   * above pass because the search matches everything, and the whole mechanism
   * is decoration that reports success.
   */
  /**
   * The four ways a name appears without anything running it.
   *
   * Each of these was green under the old text search, and the first is not a
   * curiosity: a call is deleted, the import survives review because removing
   * it is a separate thought, and the gate that exists to notice keeps
   * reporting the mechanism as reached.
   */
  test('an imported, mentioned, annotated or quoted name is not a use', async () => {
    const root = await tempRoot('devkit-canonical-path-');
    const write = async (name: string, body: string): Promise<string> => {
      const file = path.join(root, name);
      await writeFile(file, body);
      return file;
    };

    const importOnly = await write(
      'import-only.ts',
      "import { mechanism } from './elsewhere';\nexport const unrelated = 1;\n",
    );
    const commentOnly = await write(
      'comment-only.ts',
      '/** Once upon a time mechanism did this. */\nexport const unrelated = 2;\n',
    );
    const typeOnly = await write(
      'type-only.ts',
      "import type { mechanism } from './elsewhere';\nexport type Alias = ReturnType<typeof mechanism>;\nexport const unrelated = 3;\n",
    );
    const stringOnly = await write(
      'string-only.ts',
      "export const message = 'mechanism did not run';\n",
    );

    for (const file of [importOnly, commentOnly, typeOnly, stringOnly]) {
      expect(await calledFromReachable('mechanism', new Set([file]))).toBe(false);
    }

    /* And the three shapes that are uses stay uses, or the gate cries wolf. */
    const called = await write(
      'called.ts',
      "import { mechanism } from './elsewhere';\nexport const run = () => mechanism();\n",
    );
    const onAnObject = await write(
      'method.ts',
      'export const run = (thing: { mechanism: () => void }) => thing.mechanism();\n',
    );
    const passed = await write(
      'passed.ts',
      "import { mechanism } from './elsewhere';\nexport const run = () => [mechanism];\n",
    );
    for (const file of [called, onAnObject, passed]) {
      expect(await calledFromReachable('mechanism', new Set([file]))).toBe(true);
    }
  });

  test('a mechanism nothing calls is reported unreached', async () => {
    const reachable = await reachableModules(RELEASE_ENTRIES);

    expect(await calledFromReachable('thisMechanismDoesNotExist', reachable)).toBe(false);
    /*
     * And the real case the second review found: before its remediation,
     * `nodeBindingEnvironment` was declared in a reachable module and called
     * from nowhere. Its own declaration must not count as a call, or the gate
     * would have passed on it.
     */
    const bindingModule = path.join(RELEASE_SOURCE, 'engine/node-binding.ts');
    expect(
      await calledFromReachable('nodeBindingEnvironment', new Set([bindingModule])),
    ).toBe(false);
  });
});
