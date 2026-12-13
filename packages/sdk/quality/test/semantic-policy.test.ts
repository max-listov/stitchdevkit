import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { collectSourceFiles, findSemanticFindings } from '../src/semantic-policy.ts';

const tempRoot = temporaryRoots();

describe('semantic source policy', () => {
  test('rejects truly silent catches and accepts explained best-effort outcomes', async () => {
    const directory = await mkdtemp(resolve(import.meta.dir, '../.semantic-fixture-'));
    const file = resolve(directory, 'fixture.ts');

    try {
      await writeFile(
        file,
        `
          async function run() {
            try { await required(); } catch {}
            optional().catch(() => {});
            try {
              await reportTelemetry();
            } catch {
              // Browser telemetry must never interrupt the user action.
            }
            optional().catch(() => {
              /* The cache entry exposes the failure to subscribers. */
            });
          }
        `,
      );

      const findings = findSemanticFindings([file]);
      const errors = findings.filter((finding) => finding.severity === 'error');
      expect(errors).toHaveLength(2);
      expect(errors.every((finding) => finding.file === file)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('a test fixture factory keeps its empty default, and the same parameter in production code is reported', async () => {
    const directory = await mkdtemp(resolve(import.meta.dir, '../.semantic-fixture-'));
    const factory = `
      interface OfferSeed { id: string; price?: number }
      function offer(seed: OfferSeed = {}): Offer {
        return { id: 'o1', price: 100, ...seed };
      }
    `;
    try {
      const files = ['x.test.ts', 'x.spec.tsx', '__tests__/x.ts', 'x.ts'].map((name) =>
        resolve(directory, name),
      );
      await mkdir(resolve(directory, '__tests__'), { recursive: true });
      for (const file of files) await writeFile(file, factory);

      const findings = findSemanticFindings(files).filter(
        (finding) => finding.rule === 'domain-empty-default',
      );
      expect(findings.map((finding) => finding.file)).toEqual([
        resolve(directory, 'x.ts'),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test('reports typed empty domain defaults without blocking conventional option bags', async () => {
    const directory = await mkdtemp(resolve(import.meta.dir, '../.semantic-fixture-'));
    const file = resolve(directory, 'fixture.ts');

    try {
      await writeFile(
        file,
        `
          type Rows = [Row, Row];
          interface State { id: string }
          function required(rows: Rows = []) {}
          function alsoRequired(state: State = {}) {}
          function optionsBag(options: Options = {}) {}
          function shortOptions(opts: Options = {}) {}
          function parameters(params: Params = []) {}
        `,
      );

      const findings = findSemanticFindings([file]);
      expect(findings).toHaveLength(2);
      expect(
        findings.every(
          (finding) =>
            finding.rule === 'domain-empty-default' && finding.severity === 'warning',
        ),
      ).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/*
 * The finding asks whether callers owed data the empty default hides. A type that says in the
 * signature that the empty object is a whole value of it has already answered: two consumers
 * heard the same line on every release for such defaults, and nothing was missing in either.
 */
describe('an empty default whose type says it is whole', () => {
  test('Partial, Readonly<Partial>, an all-optional literal and their intersection are not named', async () => {
    const root = await tempRoot('devkit-empty-default-');
    const file = resolve(root, 'fixture.ts');
    await writeFile(
      file,
      `
        export function send(overrides: Partial<SendInput<Message>> = {}) {}
        export function frozen(overrides: Readonly<Partial<Offer>> = {}) {}
        export function box({ height = 3, floor = 'oak' }: { height?: number; floor?: string } = {}) {}
        export function both(extra: Partial<A> & { note?: string } = {}) {}
        export function keyed(labels: { [key: string]: string } = {}) {}
      `,
    );
    expect(findSemanticFindings([file])).toEqual([]);
  });

  test('a required member anywhere in the type is named, and a type the scan cannot read is said as not checked', async () => {
    const root = await tempRoot('devkit-empty-default-');
    const file = resolve(root, 'fixture.ts');
    await writeFile(
      file,
      `
        export function named(state: State = {}) {}
        export function partly({ height = 3 }: { height?: number; floor: string } = {}) {}
        export function frozen(state: Readonly<State> = {}) {}
        export function rows(rows: Rows = []) {}
        interface Owed { id: string; note?: string }
        export function owed(seed: Owed = {}) {}
        interface Inherits extends Owed { more?: string }
        export function inherits(seed: Inherits = {}) {}
        import type { Remote } from 'some-package';
        export function remote(seed: Remote = {}) {}
        export function notAList(seed: Record<string, string> = []) {}
      `,
    );
    const findings = findSemanticFindings([file]);
    const lines = (severity: string) =>
      findings
        .filter((finding) => finding.severity === severity)
        .map((finding) => finding.line);
    expect(lines('warning')).toEqual([3, 7, 9, 12]);
    expect(lines('unchecked')).toEqual([2, 4, 5, 11]);
  });

  /*
   * A consumer's last twenty-six lines after the readable types were settled: \`Readonly<Record<…>>\`,
   * a member read by \`Type['key']\`, a type from a package of its own workspace, and twenty-one
   * \`z.output<…>\` the scan cannot read without running the schema. Unknown is not a finding.
   */
  test('a Record over an index, a member read by its key and a workspace package are read; a schema type is not checked', async () => {
    const root = await tempRoot('devkit-empty-default-');
    await mkdir(resolve(root, 'packages/shared/src'), { recursive: true });
    await writeFile(
      resolve(root, 'packages/shared/package.json'),
      JSON.stringify({ name: '@ws/shared', type: 'module', exports: './src/index.ts' }),
    );
    await writeFile(
      resolve(root, 'packages/shared/src/index.ts'),
      'export interface SharedQuery { limit?: number }\nexport interface SharedRow { id: string }\n',
    );
    await mkdir(resolve(root, 'node_modules/@ws'), { recursive: true });
    await symlink(
      resolve(root, 'packages/shared'),
      resolve(root, 'node_modules/@ws/shared'),
    );
    await mkdir(resolve(root, 'node_modules/registry-pkg'), { recursive: true });
    await writeFile(
      resolve(root, 'node_modules/registry-pkg/package.json'),
      JSON.stringify({ name: 'registry-pkg', exports: './index.ts' }),
    );
    await writeFile(
      resolve(root, 'node_modules/registry-pkg/index.ts'),
      'export interface Remote { limit?: number }\n',
    );
    const file = resolve(root, 'app.ts');
    await writeFile(
      file,
      `
        import type { SharedQuery, SharedRow } from '@ws/shared';
        import type { Remote } from 'registry-pkg';
        import type { z } from 'zod';
        interface FeedPage { sets: Record<string, number>; rows: readonly string[]; owed: { id: string } }
        export function counts(byKey: Readonly<Record<string, number>> = {}) {}
        export function keyed(byKey: Record<PropertyKey, number> = {}) {}
        export function sets(sets: FeedPage['sets'] = {}, rows: FeedPage['rows'] = []) {}
        export function query(query: SharedQuery = {}) {}
        export function owedKeys(byKey: Record<'a' | 'b', number> = {}) {}
        export function owedMember(owed: FeedPage['owed'] = {}) {}
        export function sharedRow(row: SharedRow = {}) {}
        export function remote(seed: Remote = {}) {}
        export function schema(input: z.output<typeof Input> = {}) {}
      `,
    );
    const findings = findSemanticFindings([file]);
    const lines = (severity: string) =>
      findings
        .filter((finding) => finding.severity === severity)
        .map((finding) => finding.line);
    expect(lines('warning')).toEqual([10, 11, 12]);
    expect(lines('unchecked')).toEqual([13, 14]);
  });

  /*
   * A named type is read through its declaration: in the file, or in the relative module that
   * declares or re-exports it. A consumer heard forty-seven filters and injection points named
   * on every gate (\`query: ListStudioAssetsQuery = {}\`), each a type of optional members only.
   */
  test('a named type whose members and bases are all optional is not named, wherever the file imports it from', async () => {
    const root = await tempRoot('devkit-empty-default-');
    await mkdir(resolve(root, 'types'), { recursive: true });
    await writeFile(
      resolve(root, 'types/inner.ts'),
      `
        export interface Query { limit?: number; after?: string }
        export type Labels = { [key: string]: string };
        export type Config = Readonly<{ url?: string }> & Partial<Remote>;
      `,
    );
    await writeFile(
      resolve(root, 'types/index.ts'),
      `
        export { Query as ListQuery } from './inner.ts';
        export * from './inner.ts';
      `,
    );
    const file = resolve(root, 'service.ts');
    await writeFile(
      file,
      `
        import type { ListQuery, Labels } from './types/index.js';
        import { type Config } from './types/inner.ts';
        interface Base { verbose?: boolean }
        interface Local extends Base, Partial<Remote> { name?: string }
        type Alias = Local;
        export function list(query: ListQuery = {}) {}
        export function label(labels: Labels = {}) {}
        export function create(config: Config = {}) {}
        export function local(seed: Local = {}) {}
        export function alias(seed: Alias = {}) {}
      `,
    );
    expect(
      findSemanticFindings([file]).filter(
        (finding) => finding.rule === 'domain-empty-default',
      ),
    ).toEqual([]);
  });

  /*
   * An array type cannot require an element, so \`[]\` is its value for «none»: twenty-six of
   * twenty-six named lists in a consumer were exactly that.
   */
  test('an empty list typed as a list is not named', async () => {
    const root = await tempRoot('devkit-empty-default-');
    const file = resolve(root, 'fixture.ts');
    await writeFile(
      file,
      `
        type Violations = readonly Violation[];
        export function refused(code: string, violations: readonly Violation[] = []): never {}
        export function rows(rows: Partial<Row>[] = []) {}
        export function generic(rows: Array<Row> = [], frozen: ReadonlyArray<Row> = []) {}
        export function aliased(violations: Violations = []) {}
        export function maybe(rows: Row[] | undefined = []) {}
      `,
    );
    expect(findSemanticFindings([file])).toEqual([]);
  });
});

describe('a module that exists for tests', () => {
  /*
   * A factory in a test-support module is the fixture, as one in a test file is: a consumer's
   * eight findings of the rule outside production code were all such factories.
   */
  test('is read by the names the family gives one, relative to the root and not above it', async () => {
    const parent = await tempRoot('devkit-test-support-');
    const root = resolve(parent, 'testing/repo');
    const names = [
      'src/session.test-support.ts',
      'src/scene.fixture.ts',
      'src/testing/compute-scene.ts',
      'src/fixtures/offer.ts',
      'src/testing-replica.ts',
      'src/production.ts',
    ];
    const files = names.map((name) => resolve(root, name));
    for (const file of files) {
      await mkdir(resolve(file, '..'), { recursive: true });
      await writeFile(file, 'export function offer(seed: Seed = {}) {}\n');
    }
    expect(
      findSemanticFindings(files, { root })
        .filter((finding) => finding.rule === 'domain-empty-default')
        .map((finding) => finding.file),
    ).toEqual([resolve(root, 'src/production.ts')]);
  });
});

describe('source enumeration', () => {
  /*
   * The digest must be equal by construction between a developer machine and
   * a release candidate: only files git would ship may enter it. A local
   * ignored build directory once carried its .ts files into the local digest
   * and failed the release with "policy changed" on a green tree.
   */
  test('inside a git tree, enumerates what git would ship and nothing else', async () => {
    const root = await tempRoot('devkit-quality-git-');
    const git = (...args: string[]) => {
      requireProcessSync(['git', '-C', root, ...args], process.cwd());
    };
    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'fixture');
    await writeFile(resolve(root, '.gitignore'), '.next-dev/\n');
    await writeFile(resolve(root, 'tracked.ts'), 'export const tracked = 1;\n');
    git('add', '.');
    git('commit', '-m', 'fixture');
    await writeFile(resolve(root, 'untracked.ts'), 'export const fresh = 1;\n');
    await mkdir(resolve(root, '.next-dev'));
    await writeFile(
      resolve(root, '.next-dev/artifact.ts'),
      'export const artifact = 1;\n',
    );

    const files = (await collectSourceFiles([root])).sort();
    expect(files).toEqual([resolve(root, 'tracked.ts'), resolve(root, 'untracked.ts')]);
  });
});
