import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ProductInstallerCheck,
  ProductInstallerProofSchema,
  proveProductInstaller,
  sealInstallableRelease,
} from 'stitchdevkit/release/installable';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  demoDeclaration,
  demoProduct,
  type InstallerDefect,
  InstallerDefectSchema,
  writeDemoRelease,
} from './fixtures/installable-demo.ts';

const roots = temporaryRoots();

const VERSIONS: ReadonlyArray<readonly ['older' | 'newer', string]> = [
  ['older', '1.0.0'],
  ['newer', '1.1.0'],
];

/** Prove the demo product whose installer has these defects. */
async function prove(...defects: InstallerDefect[]) {
  const root = await roots('installable-proof-');
  for (const [name, version] of VERSIONS)
    await sealInstallableRelease({
      folder: await writeDemoRelease(path.join(root, name), version, defects),
      product: demoProduct,
      /* An installer may read what its product adds to the manifest, so the proof keeps it. */
      release: { ...demoDeclaration(version), fields: { channel: 'proof' } },
    });
  return await proveProductInstaller({
    product: demoProduct,
    folder: path.join(root, 'newer'),
    olderFolder: path.join(root, 'older'),
  });
}

/* Each defect alone reddens exactly the checks that exist for it. */
const SEEN: Record<InstallerDefect, ProductInstallerCheck['id'][]> = {
  'no-signature-check': ['damaged-file', 'foreign-signature'],
  'no-checksum-check': ['damaged-file'],
  downgrades: ['downgrade'],
  'no-lock': ['two-at-once'],
  /* A lock only where mkdir is atomic: the proof runs it where it is not, so it never passes by
   * luck. The folder of a killed run also stays, and keeps the next installation out. */
  'mkdir-lock': ['interruption', 'two-at-once'],
  'no-report': ['first-install'],
  'no-reason': [
    'downgrade',
    'damaged-file',
    'foreign-signature',
    'another-version',
    'two-at-once',
  ],
  'not-atomic': ['interruption'],
  'ignores-version': ['another-version'],
  'one-signature-only': ['two-signatures'],
  /* The command of a clean machine: it starts where the runtime is on PATH, and nowhere else. */
  'runtime-by-name': ['bare-terminal'],
};

describe('the proof of an installer', () => {
  test('an installer that follows the contract passes every check', async () => {
    const proof = await prove();
    expect(proof.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([]);
    expect(proof).toMatchObject({ ok: true, version: '1.1.0', olderVersion: '1.0.0' });
  });

  test('without ps nothing is judged: every check is not-run and says what is missing', async () => {
    const root = await roots('installable-proof-no-ps-');
    const programs = path.join(root, 'bin');
    await mkdir(programs);
    await symlink(process.execPath, path.join(programs, 'bun'));
    for (const [name, version] of VERSIONS)
      await sealInstallableRelease({
        folder: await writeDemoRelease(path.join(root, name), version),
        product: demoProduct,
        release: { ...demoDeclaration(version), fields: { channel: 'proof' } },
      });
    await writeFile(
      path.join(root, 'product.ts'),
      `export const product = ${JSON.stringify(demoProduct)};\n`,
    );
    const cli = path.resolve(import.meta.dir, '../src/devkit-cli.ts');
    const proved = await runProcess(
      [
        process.execPath,
        cli,
        'installable',
        'prove',
        '--product',
        'product.ts',
        '--folder',
        'newer',
        '--older',
        'older',
        '--json',
      ],
      root,
      { environment: { PATH: programs, HOME: root, TMPDIR: root } },
    );
    expect(proved.exitCode, proved.stderr).toBe(1);
    const proof = ProductInstallerProofSchema.parse(JSON.parse(proved.stdout));
    expect(proof.ok).toBe(false);
    expect(proof.checks).toHaveLength(13);
    for (const check of proof.checks)
      expect(check).toMatchObject({
        outcome: 'not-run',
        detail: expect.stringContaining('ps (package procps)'),
      });
  });

  /* Side by side: a proof waits far more than it computes. */
  test('a defect of the installer reddens the check that exists for it, and no proof of it is green', async () => {
    const proofs = await Promise.all(
      Object.keys(SEEN).map(async (key) => {
        const defect = InstallerDefectSchema.parse(key);
        return { defect, proof: await prove(defect) };
      }),
    );
    const failed = Object.fromEntries(
      proofs.map(({ defect, proof }) => [
        defect,
        proof.checks.filter(({ outcome }) => outcome === 'failed').map(({ id }) => id),
      ]),
    );
    expect(failed).toEqual(SEEN);
    expect(proofs.filter(({ proof }) => proof.ok)).toEqual([]);
    /* What had no chance to run is named, not left out. */
    const silent = proofs.find(({ defect }) => defect === 'no-report')?.proof;
    expect(silent?.checks.filter(({ outcome }) => outcome === 'not-run')).toHaveLength(
      12,
    );
  });
});
