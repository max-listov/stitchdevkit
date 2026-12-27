import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  EVIDENCE_DIR,
  EVIDENCE_MANIFEST,
  EVIDENCE_MEDIA,
  EVIDENCE_VERSION,
  EvidenceFileSchema,
  EvidenceIdSchema,
  type EvidenceManifest,
  EvidenceManifestSchema,
  evidenceDirOf,
  evidenceFiles,
  evidenceManifestProblems,
  evidenceMatchText,
  evidenceMediaOf,
  evidenceProves,
  evidenceShape,
  mediaBytesMatch,
  sniffMediaBytes,
} from 'stitchdevkit/evidence';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { inspectEvidenceFolders } from '../src/evidence-contract.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const tempRoot = temporaryRoots();

const PNG_BYTES = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00');
const AVIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00,
  0x00, 0x00,
]);
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);
const WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

function validManifest(taskPath: string, shotFile = 'shot.png'): EvidenceManifest {
  return {
    version: 3,
    task: taskPath,
    rounds: [
      {
        id: 'r1',
        capturedAt: '2026-12-27 10:00 +00:00',
        environment: 'local',
        source: { commit: 'a1b2c3d' },
        items: [
          {
            id: 'main-proof',
            name: 'Primary result capture',
            proves: ['shows updated state'],
            shots: [{ file: shotFile, caption: 'Result', viewport: '1280x720' }],
          },
        ],
      },
    ],
  };
}

async function seedTree(files: Record<string, string | Uint8Array>): Promise<string> {
  const root = await tempRoot('evidence-contract-');
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    await mkdir(path.dirname(absolute), { recursive: true });
    if (typeof content === 'string') {
      await writeFile(absolute, content, 'utf8');
    } else {
      await writeFile(absolute, content);
    }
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

describe('stitchdevkit/evidence browser-safe v3 contract', () => {
  test('validates manifests, derives item shapes, computes paths, matches proves, and verifies signatures', () => {
    expect(EVIDENCE_DIR).toBe('evidence');
    expect(EVIDENCE_MANIFEST).toBe('evidence.json');
    expect(EVIDENCE_VERSION).toBe(3);
    expect(EVIDENCE_MEDIA.png.max).toBe(3 * 1024 * 1024);
    expect(EVIDENCE_MEDIA.mp4.max).toBe(25 * 1024 * 1024);
    expect(EVIDENCE_MEDIA.json.max).toBe(512 * 1024);

    const parsed = EvidenceManifestSchema.parse(
      validManifest('docs/backlog/done/2026-12-27-demo.md'),
    );
    expect(parsed.version).toBe(3);
    expect(evidenceManifestProblems(parsed)).toEqual([]);

    expect(evidenceDirOf('docs/backlog/done/2026-12-27-demo.md')).toBe(
      'docs/evidence/2026-12-27-demo',
    );
    expect(evidenceDirOf('data/docs/backlog/inbox/2026-12-27-demo.md')).toBe(
      'data/docs/evidence/2026-12-27-demo',
    );
    expect(evidenceDirOf('backlog/in-progress/2026-12-27-demo.md')).toBe(
      'evidence/2026-12-27-demo',
    );
    expect(evidenceDirOf('docs/architecture/guide.md')).toBeNull();

    expect(evidenceMediaOf('shot.WEBP')?.type).toBe('image/webp');
    expect(evidenceMediaOf('report.log')?.media).toBe('text');
    expect(evidenceMediaOf('diagram.svg')).toBeNull();
    expect(evidenceMediaOf('noext')).toBeNull();

    expect(evidenceShape({ shots: [{ file: 'a.png' }] })).toBe('single');
    expect(evidenceShape({ shots: [{ file: 'a.png' }, { file: 'b.png' }] })).toBe(
      'series',
    );
    expect(
      evidenceShape({
        shots: [
          { file: 'a.png', state: 'before' },
          { file: 'b.png', state: 'after' },
        ],
      }),
    ).toBe('compare');
    expect(evidenceShape({ shots: [{ file: 'a.png', state: 'before' }] })).toBe('defect');
    expect(evidenceFiles({ shots: [{ file: 'a.png' }, { file: 'b.png' }] })).toEqual([
      'a.png',
      'b.png',
    ]);

    expect(evidenceMatchText('  `Shows`  **Updated**  State  ')).toBe(
      'shows updated state',
    );
    expect(
      evidenceProves(
        { proves: ['shows updated state'] },
        'The page `shows` **updated** state immediately.',
      ),
    ).toBe(true);
    expect(evidenceProves({ proves: ['unrelated'] }, 'Different check')).toBe(false);

    expect(mediaBytesMatch('png', PNG_BYTES)).toBe(true);
    expect(mediaBytesMatch('jpg', JPEG_BYTES)).toBe(true);
    expect(mediaBytesMatch('jpeg', JPEG_BYTES)).toBe(true);
    expect(mediaBytesMatch('webp', WEBP_BYTES)).toBe(true);
    expect(mediaBytesMatch('gif', GIF_BYTES)).toBe(true);
    expect(mediaBytesMatch('avif', AVIF_BYTES)).toBe(true);
    expect(mediaBytesMatch('mp4', MP4_BYTES)).toBe(true);
    expect(mediaBytesMatch('webm', WEBM_BYTES)).toBe(true);
    expect(mediaBytesMatch('txt', new TextEncoder().encode('ok\n'))).toBe(true);
    expect(mediaBytesMatch('txt', new Uint8Array([0x61, 0x00, 0x62]))).toBe(false);
    expect(mediaBytesMatch('png', new TextEncoder().encode('<html></html>'))).toBe(false);
    expect(mediaBytesMatch('svg', new TextEncoder().encode('<svg></svg>'))).toBe(false);

    expect(sniffMediaBytes(PNG_BYTES)).toBe('png');
    expect(sniffMediaBytes(JPEG_BYTES)).toBe('jpg');
    expect(sniffMediaBytes(WEBP_BYTES)).toBe('webp');
    expect(sniffMediaBytes(GIF_BYTES)).toBe('gif');
    expect(sniffMediaBytes(AVIF_BYTES)).toBe('avif');
    expect(sniffMediaBytes(MP4_BYTES)).toBe('mp4');
    expect(sniffMediaBytes(WEBM_BYTES)).toBe('webm');
    expect(sniffMediaBytes(new TextEncoder().encode('plain text'))).toBeNull();
  });

  test('refuses traversal, evidence.json as shot, after without before, mixed shots, duplicate ids, unknown fields, and wrong versions', () => {
    expect(EvidenceFileSchema.safeParse('../secret.png').success).toBe(false);
    expect(EvidenceFileSchema.safeParse('nested/shot.png').success).toBe(false);
    expect(EvidenceFileSchema.safeParse('evidence.json').success).toBe(false);
    expect(EvidenceFileSchema.safeParse('vector.svg').success).toBe(false);
    expect(EvidenceIdSchema.safeParse('Bad_Id').success).toBe(false);

    expect(evidenceManifestProblems({ version: 2 })[0]).toContain('only version 3');
    expect(evidenceManifestProblems({})[0]).toContain('(missing)');
    expect(evidenceManifestProblems('not-object')[0]).toContain('JSON object');

    const afterWithoutBefore = validManifest('docs/backlog/done/a.md');
    const afterItem = afterWithoutBefore.rounds[0]?.items[0];
    if (afterItem) {
      afterItem.shots = [{ file: 'shot.png', state: 'after' }];
    }
    expect(evidenceManifestProblems(afterWithoutBefore).join('\n')).toContain(
      '"after" shot requires a "before" shot',
    );

    const mixedShots = validManifest('docs/backlog/done/a.md');
    const mixedItem = mixedShots.rounds[0]?.items[0];
    if (mixedItem) {
      mixedItem.shots = [{ file: 'a.png', state: 'before' }, { file: 'b.png' }];
    }
    expect(evidenceManifestProblems(mixedShots).join('\n')).toContain(
      'cannot mix before/after comparison shots with plain shots',
    );

    const dupItems = validManifest('docs/backlog/done/a.md');
    dupItems.rounds[0]?.items.push({
      id: 'main-proof',
      name: 'Duplicate item',
      shots: [{ file: 'b.png' }],
    });
    expect(evidenceManifestProblems(dupItems).join('\n')).toContain(
      'duplicate id: main-proof',
    );

    const dupRounds = validManifest('docs/backlog/done/a.md');
    const firstRound = dupRounds.rounds[0];
    if (firstRound) dupRounds.rounds.push({ ...firstRound });
    expect(evidenceManifestProblems(dupRounds).join('\n')).toContain('duplicate id: r1');

    const extraField = {
      ...validManifest('docs/backlog/done/a.md'),
      unexpected: true,
    };
    expect(evidenceManifestProblems(extraField).length).toBeGreaterThan(0);
  });
});

describe('devkit quality evidence', () => {
  test('passes when a repository has no evidence directory and no proof-of-work', async () => {
    const root = await seedTree({
      'docs/VISION.md': '# Vision\n',
    });
    const result = await runCli(['evidence'], root);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('no evidence folders found');
  });

  test('passes when evidence folders have full valid v3 manifests, real shot files, matching tasks in any stage, and ordinary files in evidence/', async () => {
    const root = await seedTree({
      'docs/backlog/done/2026-12-01-alpha.md': '# Done task\n',
      'docs/backlog/in-progress/2026-12-01-beta.md': '# Active task\n',
      'docs/backlog/icebox/2026-12-01-gamma.md': '# Frozen task\n',
      'docs/evidence/README.md': '# Evidence index\n',
      'docs/evidence/2026-12-01-alpha/evidence.json': JSON.stringify(
        validManifest('docs/backlog/done/2026-12-01-alpha.md', 'result.png'),
      ),
      'docs/evidence/2026-12-01-alpha/result.png': PNG_BYTES,
      'docs/evidence/2026-12-01-beta/evidence.json': JSON.stringify(
        validManifest('docs/backlog/in-progress/2026-12-01-beta.md', 'output.json'),
      ),
      'docs/evidence/2026-12-01-beta/output.json': '{"ok":true}\n',
      'docs/evidence/2026-12-01-gamma/evidence.json': JSON.stringify(
        validManifest('docs/backlog/icebox/2026-12-01-gamma.md', 'capture.webp'),
      ),
      'docs/evidence/2026-12-01-gamma/capture.webp': WEBP_BYTES,
    });
    const result = await runCli(['evidence'], root);
    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out).toContain('3 folder(s) verified');
  });

  test('fails on missing evidence.json, non-v3 version, incomplete v3 manifest, missing/disguised/oversized shots, missing task, and proof-of-work', async () => {
    const oversizedText = 'a'.repeat(512 * 1024 + 16);
    const root = await seedTree({
      'docs/backlog/done/2026-12-01-no-manifest.md': '# Task\n',
      'docs/backlog/planned/2026-12-01-v2.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-string-v3.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-corrupt.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-stub-v3.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-missing-shot.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-disguised-shot.md': '# Task\n',
      'docs/backlog/inbox/2026-12-01-huge-shot.md': '# Task\n',
      'docs/evidence/2026-12-01-no-manifest/shot.png': PNG_BYTES,
      'docs/evidence/2026-12-01-v2/evidence.json': JSON.stringify({ version: 2 }),
      'docs/evidence/2026-12-01-string-v3/evidence.json': JSON.stringify({
        version: '3',
      }),
      'docs/evidence/2026-12-01-corrupt/evidence.json': '{broken json',
      'docs/evidence/2026-12-01-stub-v3/evidence.json': JSON.stringify({
        version: 3,
        extraField: true,
      }),
      'docs/evidence/2026-12-01-missing-shot/evidence.json': JSON.stringify(
        validManifest('docs/backlog/inbox/2026-12-01-missing-shot.md', 'absent.png'),
      ),
      'docs/evidence/2026-12-01-disguised-shot/evidence.json': JSON.stringify(
        validManifest('docs/backlog/inbox/2026-12-01-disguised-shot.md', 'fake.png'),
      ),
      'docs/evidence/2026-12-01-disguised-shot/fake.png': '<html>not a png</html>',
      'docs/evidence/2026-12-01-huge-shot/evidence.json': JSON.stringify(
        validManifest('docs/backlog/inbox/2026-12-01-huge-shot.md', 'big.log'),
      ),
      'docs/evidence/2026-12-01-huge-shot/big.log': oversizedText,
      'docs/evidence/2026-12-01-orphan/evidence.json': JSON.stringify(
        validManifest('docs/backlog/done/2026-12-01-orphan.md', 'shot.png'),
      ),
      'docs/evidence/2026-12-01-orphan/shot.png': PNG_BYTES,
      'docs/evidence/2026-12-01-both/shot.png': PNG_BYTES,
      'docs/proof-of-work/report.md': '# Legacy report\n',
    });

    const report = await inspectEvidenceFolders({ root });
    const summary = report.findings.map((finding) => [finding.path, finding.reason]);
    expect(summary).toContainEqual(['docs/proof-of-work', 'proof-of-work']);
    expect(summary).toContainEqual(['docs/evidence/2026-12-01-both', 'missing-manifest']);
    expect(summary).toContainEqual(['docs/evidence/2026-12-01-both', 'missing-task']);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-corrupt/evidence.json',
      'invalid-manifest-version',
    ]);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-stub-v3/evidence.json',
      'invalid-manifest',
    ]);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-missing-shot/absent.png',
      'missing-shot-file',
    ]);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-disguised-shot/fake.png',
      'shot-file-type-mismatch',
    ]);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-huge-shot/big.log',
      'shot-file-too-large',
    ]);
    expect(summary).toContainEqual(['docs/evidence/2026-12-01-orphan', 'missing-task']);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-string-v3/evidence.json',
      'invalid-manifest-version',
    ]);
    expect(summary).toContainEqual([
      'docs/evidence/2026-12-01-v2/evidence.json',
      'invalid-manifest-version',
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
      'docs/evidence/2026-12-01-missing-shot/absent.png — referenced shot file does not exist: absent.png',
    );
    expect(cli.err).toContain(
      'docs/evidence/2026-12-01-disguised-shot/fake.png — fake.png contents do not match its .png extension',
    );
    expect(cli.err).toContain(
      'docs/evidence/2026-12-01-huge-shot/big.log — big.log exceeds the 512 KiB limit',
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
      'docs/outside/evidence.json': JSON.stringify(
        validManifest('docs/backlog/done/2026-12-01-linked.md'),
      ),
      'docs/evidence/2026-12-01-link-manifest/shot.png': PNG_BYTES,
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
      'docs/evidence/2026-12-01-nested-symlinks/evidence.json': JSON.stringify(
        validManifest('docs/backlog/done/2026-12-01-nested-symlinks.md', 'shot.png'),
      ),
      'docs/evidence/2026-12-01-nested-symlinks/shot.png': PNG_BYTES,
      'docs/evidence/2026-12-01-nested-symlinks/round-1/ok.png': PNG_BYTES,
      'docs/evidence/2026-12-01-clean-nested/evidence.json': JSON.stringify(
        validManifest('docs/backlog/done/2026-12-01-clean-nested.md', 'shot.png'),
      ),
      'docs/evidence/2026-12-01-clean-nested/shot.png': PNG_BYTES,
      'docs/evidence/2026-12-01-clean-nested/round-1/extra.png': PNG_BYTES,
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
      'docs/evidence/2026-12-01-good/evidence.json': JSON.stringify(
        validManifest('docs/backlog/done/2026-12-01-good.md', 'shot.png'),
      ),
      'docs/evidence/2026-12-01-good/shot.png': PNG_BYTES,
      'docs/evidence/2026-12-01-bad/shot.png': PNG_BYTES,
      'docs/proof-of-work/legacy.md': '# Legacy\n',
      'custom-backlog/inbox/2026-12-01-custom.md': '# Custom\n',
      'custom-docs/evidence/2026-12-01-custom/evidence.json': JSON.stringify(
        validManifest('custom-backlog/inbox/2026-12-01-custom.md', 'shot.png'),
      ),
      'custom-docs/evidence/2026-12-01-custom/shot.png': PNG_BYTES,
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
      'projects/alpha/docs/evidence/2026-12-01-shared/evidence.json': JSON.stringify(
        validManifest(
          'projects/alpha/docs/backlog/done/2026-12-01-shared.md',
          'shot.png',
        ),
      ),
      'projects/alpha/docs/evidence/2026-12-01-shared/shot.png': PNG_BYTES,
      'projects/beta/docs/backlog/inbox/2026-12-01-other.md': '# Beta task\n',
      'projects/beta/docs/evidence/2026-12-01-shared/evidence.json': JSON.stringify(
        validManifest('projects/beta/docs/backlog/done/2026-12-01-shared.md', 'shot.png'),
      ),
      'projects/beta/docs/evidence/2026-12-01-shared/shot.png': PNG_BYTES,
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

  test('runs automatically as a step of devkit quality check without changing package.json', async () => {
    const root = await seedTree({
      '.passport.json': JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/consumer' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
      'src/index.ts': 'export const answer = 42;\n',
      'docs/backlog/done/2026-12-01-demo.md': '# Demo\n',
      'docs/evidence/2026-12-01-demo/shot.png': PNG_BYTES,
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
      JSON.stringify(validManifest('docs/backlog/done/2026-12-01-demo.md', 'shot.png')),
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
    expect(help.out).toContain('Usage: devkit quality evidence');

    const fail = await runCli(['evidence'], root);
    expect(fail.code).toBe(1);
    expect(fail.err).toContain('docs/proof-of-work');
  });
});
