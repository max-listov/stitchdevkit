import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { inspectEvidenceFolders } from '../src/evidence-contract.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

async function seedTree(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('evidence-contract-');
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
  return root;
}

async function runCli(argv: string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSemanticCli(argv, {
    cwd,
    packageRoot: PACKAGE_ROOT,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('devkit-quality evidence', () => {
  test('passes when a repository has no evidence directory and no proof-of-work', async () => {
    const root = await seedTree({
      'docs/VISION.md': '# Vision\n',
    });
    const result = await runCli(['evidence'], root);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('no evidence folders found');
  });

  test('passes when evidence folders have version 3 manifests, matching tasks in any stage, and ordinary files in evidence/', async () => {
    const root = await seedTree({
      'docs/backlog/done/2026-12-01-alpha.md': '# Done task\n',
      'docs/backlog/in-progress/2026-12-01-beta.md': '# Active task\n',
      'docs/backlog/icebox/2026-12-01-gamma.md': '# Frozen task\n',
      'docs/evidence/README.md': '# Evidence index\n',
      'docs/evidence/2026-12-01-alpha/evidence.json': JSON.stringify({
        version: 3,
        task: 'docs/backlog/done/2026-12-01-alpha.md',
        rounds: [],
      }),
      'docs/evidence/2026-12-01-beta/evidence.json': JSON.stringify({ version: 3 }),
      'docs/evidence/2026-12-01-gamma/evidence.json': JSON.stringify({
        version: 3,
        extraField: true,
      }),
    });
    const result = await runCli(['evidence'], root);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('3 folder(s) verified');
  });

  test('fails on missing evidence.json, non-v3 version (including string "3" and corrupt JSON), missing task, and proof-of-work', async () => {
    const root = await seedTree({
      'docs/backlog/done/2026-12-01-no-manifest.md': '# Task\n',
      'docs/backlog/planned/2026-12-01-v2.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-string-v3.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-corrupt.md': '# Task\n',
      'docs/evidence/2026-12-01-no-manifest/shot.png': 'png-bytes',
      'docs/evidence/2026-12-01-v2/evidence.json': JSON.stringify({ version: 2 }),
      'docs/evidence/2026-12-01-string-v3/evidence.json': JSON.stringify({
        version: '3',
      }),
      'docs/evidence/2026-12-01-corrupt/evidence.json': '{broken json',
      'docs/evidence/2026-12-01-orphan/evidence.json': JSON.stringify({ version: 3 }),
      'docs/evidence/2026-12-01-both/shot.png': 'png-bytes',
      'docs/proof-of-work/report.md': '# Legacy report\n',
    });

    const report = await inspectEvidenceFolders({ root });
    expect(report.findings.map((finding) => [finding.path, finding.reason])).toEqual([
      ['docs/proof-of-work', 'proof-of-work'],
      ['docs/evidence/2026-12-01-both', 'missing-manifest'],
      ['docs/evidence/2026-12-01-both', 'missing-task'],
      ['docs/evidence/2026-12-01-corrupt/evidence.json', 'invalid-manifest-version'],
      ['docs/evidence/2026-12-01-no-manifest', 'missing-manifest'],
      ['docs/evidence/2026-12-01-orphan', 'missing-task'],
      ['docs/evidence/2026-12-01-string-v3/evidence.json', 'invalid-manifest-version'],
      ['docs/evidence/2026-12-01-v2/evidence.json', 'invalid-manifest-version'],
    ]);

    const cli = await runCli(['evidence'], root);
    expect(cli.code).toBe(1);
    expect(cli.err).toContain(
      'docs/evidence/2026-12-01-no-manifest — missing evidence.json',
    );
    expect(cli.err).toContain(
      'docs/evidence/2026-12-01-v2/evidence.json — evidence.json must declare numeric "version": 3',
    );
    expect(cli.err).toContain(
      'docs/evidence/2026-12-01-orphan — no matching backlog task 2026-12-01-orphan.md in any stage',
    );
    expect(cli.err).toContain(
      'docs/proof-of-work — legacy proof-of-work/ directory is forbidden',
    );
  });

  test('fails closed on symlinks inside evidence/, symlinked/file evidence roots, symlinked proof-of-work, and directory manifests', async () => {
    const root = await seedTree({
      'docs/backlog/done/2026-12-01-linked.md': '# Task\n',
      'docs/backlog/done/2026-12-01-link-manifest.md': '# Task\n',
      'docs/backlog/done/2026-12-01-dir-manifest.md': '# Task\n',
      'docs/outside/evidence.json': JSON.stringify({ version: 3 }),
      'docs/evidence/2026-12-01-link-manifest/shot.png': 'bytes',
      'docs/evidence/2026-12-01-dir-manifest/evidence.json/nested.txt': 'not a file',
    });
    await symlink(
      path.join(root, 'docs/outside'),
      path.join(root, 'docs/evidence/2026-12-01-linked'),
    );
    await symlink(
      path.join(root, 'docs/outside/evidence.json'),
      path.join(root, 'docs/evidence/2026-12-01-link-manifest/evidence.json'),
    );
    await symlink(path.join(root, 'docs/outside'), path.join(root, 'docs/proof-of-work'));

    const report = await inspectEvidenceFolders({ root });
    expect(report.findings.map((finding) => [finding.path, finding.reason])).toEqual([
      ['docs/proof-of-work', 'proof-of-work'],
      ['docs/evidence/2026-12-01-dir-manifest/evidence.json', 'unreadable-manifest'],
      ['docs/evidence/2026-12-01-link-manifest/evidence.json', 'unreadable-manifest'],
      ['docs/evidence/2026-12-01-linked', 'symlink-in-evidence'],
    ]);

    const fileEvidenceRoot = await seedTree({ 'docs/evidence': 'not a directory' });
    expect(
      (await inspectEvidenceFolders({ root: fileEvidenceRoot })).findings.map((f) => [
        f.path,
        f.reason,
      ]),
    ).toEqual([['docs/evidence', 'unreadable-evidence']]);

    const symlinkEvidenceRoot = await seedTree({ 'docs/outside/README.md': '# Outside' });
    await symlink(
      path.join(symlinkEvidenceRoot, 'docs/outside'),
      path.join(symlinkEvidenceRoot, 'docs/evidence'),
    );
    expect(
      (await inspectEvidenceFolders({ root: symlinkEvidenceRoot })).findings.map((f) => [
        f.path,
        f.reason,
      ]),
    ).toEqual([['docs/evidence', 'symlink-in-evidence']]);
  });

  test('refuses symlinks anywhere inside evidence/<task>/ while allowing regular nested files', async () => {
    const root = await seedTree({
      'docs/backlog/done/2026-12-01-nested-symlinks.md': '# Task with symlinks\n',
      'docs/backlog/done/2026-12-01-clean-nested.md': '# Clean nested task\n',
      'docs/outside/secret.txt': 'outside-secret',
      'docs/outside-dir/ignored.txt': 'outside-dir',
      'docs/evidence/2026-12-01-nested-symlinks/evidence.json': JSON.stringify({
        version: 3,
      }),
      'docs/evidence/2026-12-01-nested-symlinks/round-1/ok.png': 'real-bytes',
      'docs/evidence/2026-12-01-clean-nested/evidence.json': JSON.stringify({
        version: 3,
      }),
      'docs/evidence/2026-12-01-clean-nested/round-1/shot.png': 'real-bytes',
    });
    await symlink(
      path.join(root, 'docs/outside/secret.txt'),
      path.join(root, 'docs/evidence/2026-12-01-nested-symlinks/direct-link.png'),
    );
    await symlink(
      path.join(root, 'docs/outside-dir'),
      path.join(root, 'docs/evidence/2026-12-01-nested-symlinks/linked-subdir'),
    );
    await symlink(
      path.join(root, 'docs/outside/secret.txt'),
      path.join(root, 'docs/evidence/2026-12-01-nested-symlinks/round-1/deep-link.png'),
    );

    /* Negative control: every symlink inside evidence/<task>/ is refused in full and single-folder scans. */
    const report = await inspectEvidenceFolders({ root });
    expect(report.findings.map((finding) => [finding.path, finding.reason])).toEqual([
      ['docs/evidence/2026-12-01-nested-symlinks/direct-link.png', 'symlink-in-evidence'],
      ['docs/evidence/2026-12-01-nested-symlinks/linked-subdir', 'symlink-in-evidence'],
      [
        'docs/evidence/2026-12-01-nested-symlinks/round-1/deep-link.png',
        'symlink-in-evidence',
      ],
    ]);

    const singleBad = await runCli(
      ['evidence', 'docs/evidence/2026-12-01-nested-symlinks'],
      root,
    );
    expect(singleBad.code).toBe(1);
    expect(singleBad.err).toContain(
      'docs/evidence/2026-12-01-nested-symlinks/direct-link.png',
    );
    expect(singleBad.err).toContain(
      'docs/evidence/2026-12-01-nested-symlinks/linked-subdir',
    );
    expect(singleBad.err).toContain(
      'docs/evidence/2026-12-01-nested-symlinks/round-1/deep-link.png',
    );

    /* Positive control: regular nested subdirectories and files pass without findings. */
    const singleGood = await runCli(
      ['evidence', 'docs/evidence/2026-12-01-clean-nested'],
      root,
    );
    expect(singleGood.code).toBe(0);
    expect(singleGood.err).toBe('');
    expect(singleGood.out).toContain('1 folder(s) verified');
  });

  test('supports explicit [paths...] targeting a repository, an evidence directory, a single task folder, or proof-of-work, and honors --documentation-roots / --backlog-roots', async () => {
    const root = await seedTree({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/project' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
      'docs/backlog/done/2026-12-01-good.md': '# Good\n',
      'docs/evidence/2026-12-01-good/evidence.json': JSON.stringify({ version: 3 }),
      'docs/evidence/2026-12-01-bad/shot.png': 'bytes',
      'docs/proof-of-work/legacy.md': '# Legacy\n',
      'custom-backlog/inbox/2026-12-01-custom.md': '# Custom\n',
      'custom-docs/evidence/2026-12-01-custom/evidence.json': JSON.stringify({
        version: 3,
      }),
      'custom-docs/backlog/done/2026-12-01-unrelated.md': '# Unrelated sibling\n',
    });

    expect((await runCli(['evidence', 'docs/evidence/2026-12-01-good'], root)).code).toBe(
      0,
    );
    const evidenceDirResult = await runCli(['evidence', 'docs/evidence'], root);
    expect(evidenceDirResult.code).toBe(1);
    expect(evidenceDirResult.err).toContain('docs/evidence/2026-12-01-bad');
    expect(evidenceDirResult.err).toContain('docs/proof-of-work');

    const proofTargetResult = await runCli(['evidence', 'docs/proof-of-work'], root);
    expect(proofTargetResult.code).toBe(1);
    expect(proofTargetResult.err).toContain('docs/proof-of-work');

    const repoTargetResult = await runCli(['evidence', root], '/tmp');
    expect(repoTargetResult.code).toBe(1);
    expect(repoTargetResult.err).toContain('docs/evidence/2026-12-01-bad');

    const badSingle = await runCli(['evidence', 'docs/evidence/2026-12-01-bad'], root);
    expect(badSingle.code).toBe(1);
    expect(badSingle.err).toContain(
      'docs/evidence/2026-12-01-bad — missing evidence.json',
    );
    expect(badSingle.err).toContain('no matching backlog task 2026-12-01-bad.md');

    const explicitRoots = await runCli(
      [
        'evidence',
        '--documentation-roots',
        'custom-docs',
        '--backlog-roots',
        'custom-backlog',
      ],
      root,
    );
    expect(explicitRoots.code).toBe(0);
    expect(explicitRoots.out).toContain('1 folder(s) verified');

    const emptyEvidenceRoot = await tempRoot('evidence-empty-');
    await mkdir(path.join(emptyEvidenceRoot, 'docs/evidence'), { recursive: true });
    const emptyRes = await runCli(['evidence'], emptyEvidenceRoot);
    expect(emptyRes.code).toBe(0);
    expect(emptyRes.out).toContain('no evidence folders found');

    const missing = await runCli(['evidence', 'does-not-exist'], root);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('evidence path does not exist');

    const badOpt = await runCli(['evidence', '--write'], root);
    expect(badOpt.code).toBe(2);
  });

  test('supports multi-root documentation layouts and keeps sibling project backlogs isolated', async () => {
    const root = await seedTree({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/monorepo' },
        layout: {
          documentationRoots: {
            values: ['projects/*/docs'],
            reason: 'one docs root per subproject',
          },
          backlogRoots: {
            values: ['projects/*/docs/backlog'],
            reason: 'one backlog per subproject',
          },
        },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
      'projects/alpha/docs/backlog/done/2026-12-01-shared.md': '# Alpha task\n',
      'projects/alpha/docs/evidence/2026-12-01-shared/evidence.json': JSON.stringify({
        version: 3,
      }),
      'projects/beta/docs/backlog/inbox/2026-12-01-other.md': '# Beta task\n',
      'projects/beta/docs/evidence/2026-12-01-shared/evidence.json': JSON.stringify({
        version: 3,
      }),
    });

    const report = await inspectEvidenceFolders({ root });
    expect(report.checkedFolders).toBe(2);
    expect(report.findings).toEqual([
      {
        path: 'projects/beta/docs/evidence/2026-12-01-shared',
        reason: 'missing-task',
        detail: 'no matching backlog task 2026-12-01-shared.md in any stage',
      },
    ]);
  });

  test('runs automatically as a step of devkit-quality check without changing package.json', async () => {
    const root = await seedTree({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/consumer' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
      'src/index.ts': 'export const answer = 42;\n',
      'docs/backlog/done/2026-12-01-demo.md': '# Demo\n',
      'docs/evidence/2026-12-01-demo/shot.png': 'bytes',
    });
    await typecheckedBy(root, ['src/**/*']);

    const failedCheck = await runCli(['check'], root);
    expect(failedCheck.code).toBe(1);
    expect(failedCheck.out).toContain('→ evidence');
    expect(failedCheck.err).toContain(
      'docs/evidence/2026-12-01-demo — missing evidence.json',
    );
    expect(failedCheck.err).toContain('❌ quality: evidence failed');

    await writeFile(
      path.join(root, 'docs/evidence/2026-12-01-demo/evidence.json'),
      JSON.stringify({ version: 3 }),
      'utf8',
    );
    const passedCheck = await runCli(['check'], root);
    expect(passedCheck.code).toBe(0);
    expect(passedCheck.out).toContain('→ evidence');
    expect(passedCheck.out).toContain('✅ evidence: 1 folder(s) verified');
  });

  test('help exits 0 and empty proof-of-work directory fails', async () => {
    const root = await tempRoot('evidence-contract-');
    await mkdir(path.join(root, 'docs/proof-of-work'), { recursive: true });

    const help = await runCli(['evidence', '--help'], root);
    expect(help.code).toBe(0);
    expect(help.out).toContain('Usage: devkit-quality evidence');

    const fail = await runCli(['evidence'], root);
    expect(fail.code).toBe(1);
    expect(fail.err).toContain('docs/proof-of-work');
  });
});
