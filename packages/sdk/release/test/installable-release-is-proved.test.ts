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

/* Each defect reddens exactly the checks that exist for it. */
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
    'foreign-command',
    'two-at-once',
  ],
  'not-atomic': ['interruption'],
  'ignores-version': ['another-version'],
  'one-signature-only': ['two-signatures'],
  /* The command of a clean machine: it starts where the runtime is on PATH, and nowhere else. */
  'runtime-by-name': ['bare-terminal'],
  'takes-any-file': ['foreign-command'],
  /* A curl that ends with 0 after a 404: what was not downloaded is blamed on the signature. */
  'trusts-exit-code': ['refused-download'],
};

/**
 * A proof runs the installer many times over, so defects are proved together where no check is
 * reddened by two of them: a red check then still names its one defect, and a check that no defect
 * of the group explains still fails the test. Without a report nothing after the first check runs.
 */
const TOGETHER: ReadonlyArray<readonly InstallerDefect[]> = [
  ['no-report'],
  ['no-reason', 'not-atomic', 'one-signature-only', 'runtime-by-name'],
  ['no-signature-check', 'downgrades', 'mkdir-lock', 'ignores-version', 'takes-any-file'],
  ['no-checksum-check', 'no-lock', 'trusts-exit-code'],
];

describe('the proof of an installer', () => {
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
    expect(proof.checks).toHaveLength(18);
    for (const check of proof.checks)
      expect(check).toMatchObject({
        outcome: 'not-run',
        detail: expect.stringContaining('ps (package procps)'),
      });
  });

  test('defects that share a proof redden no check in common, and every defect is in one', () => {
    expect(TOGETHER.flat().sort()).toEqual([...InstallerDefectSchema.options].sort());
    for (const defects of TOGETHER) {
      const seen = defects.flatMap((defect) => SEEN[defect]);
      expect(new Set(seen).size, defects.join(', ')).toBe(seen.length);
    }
  });

  /* Side by side: a proof waits far more than it computes. */
  test('an installer that follows the contract passes every check, and a defect reddens the one that exists for it', async () => {
    const [clean, ...proofs] = await Promise.all(
      [[], ...TOGETHER].map(async (defects: readonly InstallerDefect[]) => ({
        defects,
        proof: await prove(...defects),
      })),
    );
    expect(clean?.proof.checks.filter(({ outcome }) => outcome !== 'passed')).toEqual([]);
    expect(clean?.proof).toMatchObject({
      ok: true,
      version: '1.1.0',
      olderVersion: '1.0.0',
    });
    for (const { defects, proof } of proofs) {
      const failed = proof.checks.filter(({ outcome }) => outcome === 'failed');
      expect(failed.map(({ id }) => id).sort(), defects.join(', ')).toEqual(
        defects.flatMap((defect) => SEEN[defect]).sort(),
      );
      expect(proof.ok).toBe(false);
    }
    /* What had no chance to run is named, not left out. */
    const silent = proofs.find(({ defects }) => defects.includes('no-report'))?.proof;
    expect(silent?.checks.filter(({ outcome }) => outcome === 'not-run')).toHaveLength(
      17,
    );
  });
});
