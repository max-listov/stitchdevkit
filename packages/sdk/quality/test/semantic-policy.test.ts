import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
          function required(rows: Row[] = []) {}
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

  test('a named type, a literal with one required member, Readonly of a named type and an empty list still are', async () => {
    const root = await tempRoot('devkit-empty-default-');
    const file = resolve(root, 'fixture.ts');
    await writeFile(
      file,
      `
        export function named(state: State = {}) {}
        export function partly({ height = 3 }: { height?: number; floor: string } = {}) {}
        export function frozen(state: Readonly<State> = {}) {}
        export function rows(rows: Partial<Row>[] = []) {}
      `,
    );
    expect(findSemanticFindings([file]).map((finding) => finding.line)).toEqual([
      2, 3, 4, 5,
    ]);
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
