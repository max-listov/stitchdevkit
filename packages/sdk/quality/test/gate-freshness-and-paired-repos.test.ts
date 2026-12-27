import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  formatGateFreshness,
  inspectGateFreshness,
  recordGateFreshnessReceipt,
} from '../../src/gate-freshness.ts';
import { captureGateWorktreeSnapshot } from '../../src/gate-freshness-snapshot.ts';
import { resolveGateFreshnessStore } from '../../src/gate-freshness-store.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { describeBacklogContract } from '../src/backlog-contract-report.ts';
import { writeBacklogReport } from '../src/cli-backlog-report.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { parsePassportForCatalog } from '../src/passport.ts';
import { PairedRepoSchema } from '../src/passport-declared-schema.ts';
import { PassportCatalogSchema, PassportSchema } from '../src/passport-schema.ts';
import { statedTask } from './fixtures/stated-task.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
const qualityPackageRoot = path.resolve(import.meta.dir, '..');

async function createGitRepo(
  files: Record<string, string>,
  options: { commit?: boolean } = {},
): Promise<string> {
  const root = await tempRoot('gate-freshness-repo-');
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, statedTask(full, content));
  }
  const git = (...args: string[]) =>
    requireProcessSync(['git', '-C', root, ...args], process.cwd());
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  if (options.commit !== false) {
    git('add', '.');
    git('commit', '-m', 'initial commit');
  }
  return root;
}

describe('gate freshness out-of-Git receipt', () => {
  test('reports missing -> fresh -> STALE with exact changed count on edit, add, delete, chmod, symlink, rollback, reset and snapshot drift, while never entering Git', async () => {
    const stateHome = await tempRoot('gate-freshness-state-');
    const environment = { XDG_STATE_HOME: stateHome };
    const root = await createGitRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
      'bin/run.sh': '#!/bin/sh\necho ok\n',
    });

    /* Before any full gate run: missing -> STALE, exit 1. */
    const before = await inspectGateFreshness({ root, environment });
    expect(before.status).toBe('missing');
    expect(formatGateFreshness(before)).toBe(
      'gate: STALE (no full gate receipt recorded yet)',
    );

    const cliMissing = await runProcess(
      [process.execPath, cli, 'gate-status', root],
      process.cwd(),
      { environmentWith: { XDG_STATE_HOME: stateHome } },
    );
    expect(cliMissing.exitCode).toBe(1);
    expect(cliMissing.stdout).toContain(
      'gate: STALE (no full gate receipt recorded yet)',
    );

    /* Record full gate receipt: stored under stateHome (outside Git), tree stays clean, status is fresh. */
    const recorded = await recordGateFreshnessReceipt({
      root,
      mode: 'full',
      environment,
    });
    expect((await resolveGateFreshnessStore({ root, environment }))?.receiptPath).toBe(
      recorded.receiptPath,
    );
    expect(recorded.receiptPath.startsWith(stateHome)).toBe(true);
    expect(recorded.receiptPath.startsWith(root)).toBe(false);
    const gitStatus = requireProcessSync(
      ['git', '-C', root, 'status', '--porcelain'],
      process.cwd(),
    );
    expect(gitStatus.trim()).toBe('');

    /* Symlinked checkout path resolves to the exact same receipt path and status. */
    const aliasParent = await tempRoot('gate-freshness-alias-');
    const symlinkedRoot = path.join(aliasParent, 'linked-repo');
    await symlink(root, symlinkedRoot);
    expect(
      (await resolveGateFreshnessStore({ root: symlinkedRoot, environment }))
        ?.receiptPath,
    ).toBe(recorded.receiptPath);
    expect(
      (await inspectGateFreshness({ root: symlinkedRoot, environment })).status,
    ).toBe('fresh');

    /* Running gate-status from a subdirectory finds the repo-level receipt and reports fresh. */
    const subFresh = await inspectGateFreshness({
      root: path.join(root, 'src'),
      environment,
    });
    expect(subFresh.status).toBe('fresh');

    const cliFresh = await runProcess([process.execPath, cli, 'gate-status'], root, {
      environmentWith: { XDG_STATE_HOME: stateHome },
    });
    expect(cliFresh.exitCode).toBe(0);
    expect(cliFresh.stdout).toContain('gate: fresh');

    /* Modify 1 file -> STALE (1), then restore exact proved bytes -> fresh again. */
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 2;\n');
    const oneModified = await inspectGateFreshness({ root, environment });
    expect(oneModified.status).toBe('stale');
    if (oneModified.status === 'stale') {
      expect(oneModified.modifiedCount).toBe(1);
      expect(oneModified.modified).toEqual(['src/a.ts']);
      expect(oneModified.added).toEqual([]);
      expect(oneModified.deleted).toEqual([]);
    }
    expect(formatGateFreshness(oneModified)).toContain(
      'gate: STALE (1 file modified since last full gate;',
    );
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 1;\n');
    expect((await inspectGateFreshness({ root, environment })).status).toBe('fresh');

    /* Add untracked file (including prototype key `toString`), delete tracked file, flip executable bit, edit file -> exact count 5. */
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 2;\n');
    await writeFile(path.join(root, 'src/new.ts'), 'export const added = true;\n');
    await writeFile(path.join(root, 'toString'), 'prototype-key-filename\n');
    await unlink(path.join(root, 'src/b.ts'));
    await chmod(path.join(root, 'bin/run.sh'), 0o755);
    const fiveChanged = await inspectGateFreshness({ root, environment });
    expect(fiveChanged.status).toBe('stale');
    if (fiveChanged.status === 'stale') {
      expect(fiveChanged.modifiedCount).toBe(5);
      expect(fiveChanged.modified).toEqual(['bin/run.sh', 'src/a.ts']);
      expect(fiveChanged.added).toEqual(['src/new.ts', 'toString']);
      expect(fiveChanged.deleted).toEqual(['src/b.ts']);
    }
    const cliStaleJson = await runProcess(
      [process.execPath, cli, 'gate-status', root, '--json'],
      process.cwd(),
      { environmentWith: { XDG_STATE_HOME: stateHome } },
    );
    expect(cliStaleJson.exitCode).toBe(1);
    expect(JSON.parse(cliStaleJson.stdout).modifiedCount).toBe(5);

    /* Delete tracked prototype key `toString` after recording -> classified as deleted (not modified). */
    await recordGateFreshnessReceipt({ root, mode: 'full', environment });
    await unlink(path.join(root, 'toString'));
    const deletedProto = await inspectGateFreshness({ root, environment });
    expect(deletedProto.status).toBe('stale');
    if (deletedProto.status === 'stale') {
      expect(deletedProto.deleted).toEqual(['toString']);
      expect(deletedProto.modified).toEqual([]);
    }

    /* Record on new commit, then git reset --hard HEAD~1 -> immediately STALE with exact count. */
    requireProcessSync(['git', '-C', root, 'add', '-A'], process.cwd());
    requireProcessSync(
      ['git', '-C', root, 'commit', '-m', 'second commit'],
      process.cwd(),
    );
    await recordGateFreshnessReceipt({ root, mode: 'full', environment });
    expect((await inspectGateFreshness({ root, environment })).status).toBe('fresh');
    requireProcessSync(['git', '-C', root, 'reset', '--hard', 'HEAD~1'], process.cwd());
    const resetBack = await inspectGateFreshness({ root, environment });
    expect(resetBack.status).toBe('stale');
    if (resetBack.status === 'stale') {
      expect(resetBack.modifiedCount).toBeGreaterThanOrEqual(3);
    }

    /* Pre-captured snapshot isolation (same path scripts/gates.ts uses before chowning snapshot). */
    const snapshotRoot = await createGitRepo({
      'src/a.ts': 'export const a = 1;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    const preCaptured = await captureGateWorktreeSnapshot({ root: snapshotRoot });
    const isolatedRoot = await createGitRepo({
      'src/a.ts': 'export const a = 99;\n',
      'src/b.ts': 'export const b = 1;\n',
    });
    await recordGateFreshnessReceipt({
      root: isolatedRoot,
      snapshot: preCaptured,
      mode: 'full',
      environment,
    });
    const drift = await inspectGateFreshness({ root: isolatedRoot, environment });
    expect(drift.status).toBe('stale');
    if (drift.status === 'stale') {
      expect(drift.modifiedCount).toBe(1);
      expect(drift.modified).toEqual(['src/a.ts']);
    }

    /* Selective receipt fails requireFull: true and uses mode-accurate wording when requireFull: false. */
    await recordGateFreshnessReceipt({ root, mode: 'selective', environment });
    const selective = await inspectGateFreshness({ root, environment });
    expect(selective.status).toBe('stale');
    expect(formatGateFreshness(selective)).toContain('selective, not full');
    expect(
      (await inspectGateFreshness({ root, environment, requireFull: false })).status,
    ).toBe('fresh');
    await writeFile(path.join(root, 'src/a.ts'), 'export const a = 3;\n');
    const selectiveStale = await inspectGateFreshness({
      root,
      environment,
      requireFull: false,
    });
    expect(selectiveStale.status).toBe('stale');
    if (selectiveStale.status === 'stale') {
      expect(selectiveStale.reason).toContain('since last selective gate');
    }

    /* Tampered receipt fails closed as invalid. */
    const stored = await readFile(recorded.receiptPath, 'utf8');
    await writeFile(recorded.receiptPath, stored.replace('"selective"', '"full"'));
    const tampered = await inspectGateFreshness({ root, environment });
    expect(tampered.status).toBe('invalid');
    expect(formatGateFreshness(tampered)).toContain('receipt digest mismatch');
  });

  test('covers HOME fallback, relative XDG_STATE_HOME, symlink/excluded/unborn/truncation/root-mismatch edges and strict CLI exit codes', async () => {
    const fakeHome = await tempRoot('gate-freshness-home-');
    const root = await createGitRepo(
      {
        'src/a.ts': 'export const a = 1;\n',
        'generated/ignored.js': 'console.log(1);\n',
      },
      { commit: false },
    );
    await symlink('a.ts', path.join(root, 'src/link.ts'));

    /* Relative XDG_STATE_HOME is ignored in favor of HOME fallback. */
    const homeEnv = { XDG_STATE_HOME: 'relative/state', HOME: fakeHome };
    const { receiptPath, receipt } = await recordGateFreshnessReceipt({
      root,
      mode: 'full',
      excludedPaths: ['generated/ignored.js'],
      excludedPatterns: ['tmp/**'],
      environment: homeEnv,
    });
    expect(receipt.headCommit).toBeNull();
    expect(receiptPath.startsWith(path.join(fakeHome, '.local', 'state'))).toBe(true);

    /* Excluded paths/patterns do not stale the receipt; symlink target change DOES stale it. */
    await writeFile(path.join(root, 'generated/ignored.js'), 'console.log(2);\n');
    await mkdir(path.join(root, 'tmp'), { recursive: true });
    await writeFile(path.join(root, 'tmp/scratch.txt'), 'temp\n');
    expect((await inspectGateFreshness({ root, environment: homeEnv })).status).toBe(
      'fresh',
    );
    await unlink(path.join(root, 'src/link.ts'));
    await symlink('other.ts', path.join(root, 'src/link.ts'));
    const linkChanged = await inspectGateFreshness({ root, environment: homeEnv });
    expect(linkChanged.status).toBe('stale');
    if (linkChanged.status === 'stale') {
      expect(linkChanged.modified).toEqual(['src/link.ts']);
    }

    /* Over 20 changed files truncates formatted output with "... and N more". */
    for (let index = 0; index < 23; index += 1) {
      await writeFile(
        path.join(root, `src/extra-${index}.ts`),
        `export const n = ${index};\n`,
      );
    }
    const manyStale = await inspectGateFreshness({ root, environment: homeEnv });
    expect(formatGateFreshness(manyStale)).toContain('... and 4 more');

    /* Receipt copied from another repo fails closed on root mismatch. */
    const otherRoot = await createGitRepo({ 'index.ts': 'export const x = 1;\n' });
    const mismatch = await inspectGateFreshness({
      root: otherRoot,
      receiptPath,
    });
    expect(mismatch.status).toBe('invalid');
    if (mismatch.status === 'invalid') {
      expect(mismatch.reason).toContain('receipt belongs to');
    }

    /* Inside-checkout refusal covers direct paths, symlinks into checkout, and parent Git repo from subdirectory. */
    await expect(
      recordGateFreshnessReceipt({
        root,
        receiptPath: path.join(root, '.devkit-receipt.json'),
      }),
    ).rejects.toThrow('gate-freshness-receipt-inside-checkout');

    const linkOutside = await tempRoot('gate-freshness-sym-');
    const linkToRepo = path.join(linkOutside, 'into-repo');
    await symlink(root, linkToRepo);
    await expect(
      recordGateFreshnessReceipt({
        root,
        receiptPath: path.join(linkToRepo, 'receipt.json'),
      }),
    ).rejects.toThrow('gate-freshness-receipt-inside-checkout');

    await expect(
      recordGateFreshnessReceipt({
        root: path.join(root, 'src'),
        receiptPath: path.join(root, 'parent-receipt.json'),
      }),
    ).rejects.toThrow('gate-freshness-receipt-inside-checkout');

    /* Undeclared state root refuses explicitly; non-Git dir refuses with exit 2 (not missing). */
    await expect(recordGateFreshnessReceipt({ root, environment: {} })).rejects.toThrow(
      'gate-freshness-state-root-undeclared',
    );

    const nonGit = await tempRoot('gate-freshness-nongit-');
    await writeFile(path.join(nonGit, 'index.ts'), 'export const x = 1;\n');
    await expect(
      inspectGateFreshness({ root: nonGit, environment: homeEnv }),
    ).rejects.toThrow('gate-freshness-not-git-worktree');

    /* CLI exit code discipline: --help -> 0, unsupported flags / unknown flags / >1 path / non-Git / empty env -> 2. */
    const runCli = async (
      argv: string[],
      env: Readonly<Record<string, string | undefined>> = homeEnv,
    ) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runSemanticCli(argv, {
        cwd: root,
        packageRoot: qualityPackageRoot,
        environment: env,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    expect((await runCli(['gate-status', '--help'])).code).toBe(0);
    expect((await runCli(['gate-status', '--write'])).code).toBe(2);
    expect((await runCli(['gate-status', '--bogus'])).code).toBe(2);
    expect((await runCli(['gate-status', root, otherRoot])).code).toBe(2);
    expect((await runCli(['gate-status', nonGit])).code).toBe(2);
    expect((await runCli(['gate-status', root], {})).code).toBe(2);
    /* --json is refused on every command other than gate-status. */
    expect(await runCli(['check', '--json'])).toMatchObject({
      code: 2,
      err: 'check does not accept --json',
    });
    expect(await runCli(['backlog', '--json'])).toMatchObject({
      code: 2,
      err: 'backlog does not accept --json',
    });
  });
});

describe('pairedRepos in .passport.json', () => {
  test('validates valid and invalid pairedRepos with exact issue paths and keeps existing passports without pairedRepos compatible', () => {
    const withoutPaired = {
      schemaVersion: 1,
      identity: { repositoryId: 'example/app', project: 'app', policy: 'public-source' },
    };
    const parsedWithout = PassportSchema.safeParse(withoutPaired);
    expect(parsedWithout.success).toBe(true);
    if (parsedWithout.success) {
      expect('pairedRepos' in parsedWithout.data).toBe(false);
    }
    expect(PassportCatalogSchema.safeParse(withoutPaired).success).toBe(true);

    const validPrivate = {
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/app-dev',
        project: 'app',
        policy: 'own-private',
      },
      source: {
        repositoryId: 'example/app',
        policy: 'public-source',
        documentationRoot: 'docs',
      },
      pairedRepos: [
        {
          repositoryId: 'example/app',
          relation: 'source',
          policy: 'public-source',
          reason: 'Verify public SDK contracts and tests on contract edits',
        },
        {
          repositoryId: 'example/app-stand',
          relation: 'acceptance-stand',
          policy: 'own-private',
        },
      ],
    };
    expect(PassportSchema.safeParse(validPrivate).success).toBe(true);
    expect(PassportCatalogSchema.safeParse(validPrivate).success).toBe(true);

    /* Absent identity.policy WITH source block is private and may declare private pairs. */
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/app-dev', project: 'app' },
        source: {
          repositoryId: 'example/app',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
        pairedRepos: [
          {
            repositoryId: 'example/app-stand',
            relation: 'acceptance-stand',
            policy: 'own-private',
          },
        ],
      }).success,
    ).toBe(true);

    /* Catalog reader accepts pairedRepos alongside unknown future rules keys. */
    const cataloged = parsePassportForCatalog({
      text: JSON.stringify({
        ...validPrivate,
        rules: { futureUnknownRule: true },
      }),
      root: 'synthetic-catalog-root',
    });
    expect(cataloged.pairedRepos?.length).toBe(2);

    const validPublic = {
      schemaVersion: 1,
      identity: { repositoryId: 'example/app', project: 'app', policy: 'public-source' },
      pairedRepos: [
        {
          repositoryId: 'example/app-cli',
          relation: 'product-companion',
          policy: 'public-source',
        },
      ],
    };
    expect(PassportSchema.safeParse(validPublic).success).toBe(true);
    /* A client source passport cannot declare identity.policy client-source, nor disclose client-source pairs without being private; a paired private workspace may. */
    const clientPair = {
      repositoryId: 'example/client-portal',
      relation: 'product-companion',
      policy: 'client-source',
    };
    const ownClientWithPolicy = PassportSchema.safeParse({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/client-app',
        project: 'app',
        policy: 'client-source',
      },
      pairedRepos: [clientPair],
    });
    expect(ownClientWithPolicy.success).toBe(false);
    if (!ownClientWithPolicy.success) {
      expect(ownClientWithPolicy.error.issues.map((issue) => issue.path)).toEqual([
        ['pairedRepos', 0, 'policy'],
        ['identity', 'policy'],
      ]);
    }
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/client-app', project: 'app' },
        pairedRepos: [clientPair],
      }).success,
    ).toBe(false);
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/client-app-dev', project: 'app' },
        source: {
          repositoryId: 'example/client-app',
          policy: 'client-source',
          documentationRoot: 'docs',
        },
        pairedRepos: [clientPair],
      }).success,
    ).toBe(true);

    /* Direct PairedRepoSchema check refuses private-workspace + public-source. */
    const contradicted = PairedRepoSchema.safeParse({
      repositoryId: 'example/other-dev',
      relation: 'private-workspace',
      policy: 'public-source',
    });
    expect(contradicted.success).toBe(false);
    if (!contradicted.success) {
      expect(contradicted.error.issues[0]?.path).toEqual(['policy']);
    }

    /* Invalid cases refused by both PassportSchema and PassportCatalogSchema with exact paths. */
    const invalidCases: [string, unknown, (string | number)[]][] = [
      ['empty array', { ...withoutPaired, pairedRepos: [] }, ['pairedRepos']],
      [
        'more than 32 entries',
        {
          ...withoutPaired,
          pairedRepos: Array.from({ length: 33 }, (_, index) => ({
            repositoryId: `example/companion-${index}`,
            relation: 'product-companion',
          })),
        },
        ['pairedRepos'],
      ],
      [
        'whitespace-only reason',
        {
          ...withoutPaired,
          pairedRepos: [
            {
              repositoryId: 'example/other',
              relation: 'product-companion',
              reason: '   ',
            },
          ],
        },
        ['pairedRepos', 0, 'reason'],
      ],
      [
        'over-300-char reason',
        {
          ...withoutPaired,
          pairedRepos: [
            {
              repositoryId: 'example/other',
              relation: 'product-companion',
              reason: 'x'.repeat(301),
            },
          ],
        },
        ['pairedRepos', 0, 'reason'],
      ],
      [
        'self pairing',
        {
          ...withoutPaired,
          pairedRepos: [{ repositoryId: 'example/app', relation: 'product-companion' }],
        },
        ['pairedRepos', 0, 'repositoryId'],
      ],
      [
        'duplicate repositoryId',
        {
          ...withoutPaired,
          pairedRepos: [
            {
              repositoryId: 'example/other',
              relation: 'product-companion',
              policy: 'public-source',
            },
            {
              repositoryId: 'example/other',
              relation: 'acceptance-stand',
              policy: 'public-source',
            },
          ],
        },
        ['pairedRepos', 1, 'repositoryId'],
      ],
      [
        'public repo disclosing private-workspace',
        {
          ...withoutPaired,
          pairedRepos: [
            { repositoryId: 'example/app-dev', relation: 'private-workspace' },
          ],
        },
        ['pairedRepos', 0, 'relation'],
      ],
      [
        'undeclared policy repo disclosing client-source policy',
        {
          schemaVersion: 1,
          identity: {
            repositoryId: 'example/client-app',
            project: 'app',
          },
          pairedRepos: [
            {
              repositoryId: 'example/client-stand',
              relation: 'acceptance-stand',
              policy: 'client-source',
            },
          ],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'undeclared policy (without source) disclosing private-workspace',
        {
          schemaVersion: 1,
          identity: { repositoryId: 'example/app', project: 'app' },
          pairedRepos: [
            { repositoryId: 'example/app-dev', relation: 'private-workspace' },
          ],
        },
        ['pairedRepos', 0, 'relation'],
      ],
      [
        'private-workspace paired entry with public-source policy',
        {
          ...validPrivate,
          pairedRepos: [
            {
              repositoryId: 'example/other-dev',
              relation: 'private-workspace',
              policy: 'public-source',
            },
          ],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'conflicts with source relation',
        {
          ...validPrivate,
          pairedRepos: [{ repositoryId: 'example/app', relation: 'product-companion' }],
        },
        ['pairedRepos', 0, 'relation'],
      ],
      [
        'conflicts with source policy',
        {
          ...validPrivate,
          pairedRepos: [
            {
              repositoryId: 'example/app',
              relation: 'source',
              policy: 'client-source',
            },
          ],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      /* Naming a repository discloses it: a declaration that is not private says what each pair is. */
      [
        'public source naming a private repository as its source, without a policy',
        {
          ...withoutPaired,
          pairedRepos: [{ repositoryId: 'acme/product-dev', relation: 'source' }],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'public source naming a pair whose reason says it is private, without a policy',
        {
          ...withoutPaired,
          pairedRepos: [
            {
              repositoryId: 'acme/product-dev',
              relation: 'source',
              reason: 'the private dev workspace',
            },
          ],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'public source naming an acceptance stand without a policy',
        {
          ...withoutPaired,
          pairedRepos: [
            { repositoryId: 'acme/product-stand', relation: 'acceptance-stand' },
          ],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'undeclared policy (without source) naming a pair without a policy',
        {
          schemaVersion: 1,
          identity: { repositoryId: 'example/app', project: 'app' },
          pairedRepos: [
            { repositoryId: 'acme/product-stand', relation: 'acceptance-stand' },
          ],
        },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'public source naming a client source',
        { ...withoutPaired, pairedRepos: [clientPair] },
        ['pairedRepos', 0, 'policy'],
      ],
      [
        'filesystem path instead of owner/repo',
        {
          ...withoutPaired,
          pairedRepos: [{ repositoryId: '../sibling', relation: 'product-companion' }],
        },
        ['pairedRepos', 0, 'repositoryId'],
      ],
      [
        'unknown property rejected by strictObject',
        {
          ...withoutPaired,
          pairedRepos: [
            { repositoryId: 'example/other', relation: 'product-companion', extra: true },
          ],
        },
        ['pairedRepos', 0],
      ],
    ];
    for (const [label, candidate, expectedPath] of invalidCases) {
      const strict = PassportSchema.safeParse(candidate);
      expect(strict.success, label).toBe(false);
      if (!strict.success) {
        expect(strict.error.issues[0]?.path, label).toEqual(expectedPath);
      }
      const catalog = PassportCatalogSchema.safeParse(candidate);
      expect(catalog.success, `catalog: ${label}`).toBe(false);
    }
  });

  test('surfaces pairedRepos reminders once in backlog (green, red, JSON report) and quality check (green and red), and stays silent without pairedRepos', async () => {
    const root = await tempRoot('paired-repos-reminder-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await typecheckedBy(root, ['src/**/*.ts']);
    await mkdir(path.join(root, 'docs/backlog/planned'), { recursive: true });
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
    await writeFile(
      path.join(root, 'docs/backlog/planned/2026-11-24-task.md'),
      `---
title: Example task
description: It is broken
status: planned
created: 2026-11-24 10:00 +08:00
updated: 2026-11-24 10:00 +08:00
participants:
  - role: authored
    harness: Harness
    model: Model
    at: 2026-11-24 10:00 +08:00
category: improvement
priority: normal
---

## Plan

- [ ] Example step.
`,
    );

    /* Without pairedRepos: no paired repos line printed. */
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/app',
          project: 'app',
          policy: 'public-source',
        },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
    );
    const plainBacklog = await inspectBacklogContract({ root });
    expect(plainBacklog.pairedRepos).toEqual([]);
    expect(describeBacklogContract(plainBacklog)).not.toContain('paired repos:');

    /* With pairedRepos (no layout.backlogRoots): backlog report, JSON report and check (green & red) surface reminder once. */
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/app-dev',
          project: 'app',
          policy: 'own-private',
        },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
        pairedRepos: [
          {
            repositoryId: 'example/app',
            relation: 'source',
            policy: 'public-source',
            reason: 'Co-check source tests',
          },
        ],
      }),
    );

    const backlog = await inspectBacklogContract({ root });
    expect(backlog.findings).toEqual([]);
    expect(describeBacklogContract(backlog)).toContain(
      'paired repos: example/app (source, public-source: Co-check source tests)',
    );

    const reportPath = path.join(root, 'backlog-report.json');
    await writeBacklogReport(reportPath, backlog);
    const writtenJson = JSON.parse(await readFile(reportPath, 'utf8'));
    expect(writtenJson.pairedRepos).toEqual(backlog.pairedRepos);

    /* Red backlog branch still prints paired repos reminder. */
    await writeFile(
      path.join(root, 'docs/backlog/planned/2026-11-24-broken.md'),
      '---\ntitle: Broken\nstatus: done\n---\n',
    );
    const redBacklog = await inspectBacklogContract({ root });
    expect(redBacklog.findings.length).toBeGreaterThan(0);
    expect(describeBacklogContract(redBacklog)).toContain(
      'paired repos: example/app (source, public-source: Co-check source tests)',
    );
    await unlink(path.join(root, 'docs/backlog/planned/2026-11-24-broken.md'));

    /* Green check prints reminder once. */
    const outGreen: string[] = [];
    const errGreen: string[] = [];
    const codeGreen = await runSemanticCli(['check'], {
      cwd: root,
      packageRoot: qualityPackageRoot,
      out: (line) => outGreen.push(line),
      err: (line) => errGreen.push(line),
    });
    expect(codeGreen).toBe(0);
    expect(
      outGreen.filter((line) => line.includes('paired repos: example/app')).length,
    ).toBe(1);

    /* Red check (silent catch) still prints reminder once. */
    await writeFile(
      path.join(root, 'src/index.ts'),
      'try { JSON.parse("x"); } catch {}\n',
    );
    const outRed: string[] = [];
    const errRed: string[] = [];
    const codeRed = await runSemanticCli(['check'], {
      cwd: root,
      packageRoot: qualityPackageRoot,
      out: (line) => outRed.push(line),
      err: (line) => errRed.push(line),
    });
    expect(codeRed).toBe(1);
    expect(
      outRed.filter((line) => line.includes('paired repos: example/app')).length,
    ).toBe(1);

    /* With explicit layout.backlogRoots + pairedRepos: check prints reminder once (from backlog step), not twice. */
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: {
          repositoryId: 'example/app-dev',
          project: 'app',
          policy: 'own-private',
        },
        layout: {
          backlogRoots: { values: ['docs/backlog'], reason: 'explicit in test' },
        },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
        pairedRepos: [
          {
            repositoryId: 'example/app',
            relation: 'source',
            policy: 'public-source',
            reason: 'Co-check source tests',
          },
        ],
      }),
    );
    const outWithBacklog: string[] = [];
    const errWithBacklog: string[] = [];
    const codeWithBacklog = await runSemanticCli(['check'], {
      cwd: root,
      packageRoot: qualityPackageRoot,
      out: (line) => outWithBacklog.push(line),
      err: (line) => errWithBacklog.push(line),
    });
    expect(codeWithBacklog).toBe(0);
    const occurrences =
      outWithBacklog.join('\n').split('paired repos: example/app').length - 1;
    expect(occurrences).toBe(1);
  });
});
