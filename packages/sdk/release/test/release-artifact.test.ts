import { describe, expect, test } from 'bun:test';
import { appendFile, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { describeArtifactGateReceipt } from '../src/artifact/artifact-gate-receipt.ts';
import { computeArtifactIdentity } from '../src/artifact/hermetic-artifact.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  adoptReleaseArtifact,
  packReleaseArtifact,
  readArtifactGateReceipt,
  releaseArtifactManifestFile,
} from '../src/engine/release-artifact.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { executeEveryReleaseGate } from '../src/plan/gate-execution.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { createReleaseFixture, executedGatesFor } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function scratch(): Promise<string> {
  const root = await tempRoot('stitchdevkit-release-artifact-');
  return root;
}

const identity = computeArtifactIdentity({
  release: computeReleaseIdentity({
    sha: 'a'.repeat(40),
    buildInputFingerprints: { lockfile: 'f'.repeat(64) },
  }),
  platform: process.platform,
  arch: process.arch,
  runtimeVersion: `bun-${Bun.version}`,
});

/**
 * Verifying bytes answers "are these the bytes that were packed". It does not
 * answer "are these the bytes we asked for", and adoption is the second
 * question — which nothing used to ask.
 *
 * `manifest.identity.release` is exactly `release-identity/v1`: the object the
 * whole three-level identity scheme exists to produce. It travelled with every
 * artifact and was compared against nothing. So an artifact that is honestly
 * built, honestly signed and from a different revision landed in the candidate
 * of this SHA and every downstream check agreed with it.
 */
describe('an adopted artifact proves it came from this revision', () => {
  const OTHER_INPUTS = { lockfile: 'e'.repeat(64) };

  function identityFor(sha: string, fingerprints: Record<string, string>) {
    return computeArtifactIdentity({
      release: computeReleaseIdentity({ sha, buildInputFingerprints: fingerprints }),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    });
  }

  async function packedWith(
    packedIdentity: ReturnType<typeof computeArtifactIdentity>,
    fingerprints: Record<string, string>,
  ) {
    const builder = await createReleaseFixture();
    const artifactRoot = path.join(await scratch(), 'artifact');
    await prepareRelease(builder.options);
    await packReleaseArtifact({
      identity: packedIdentity,
      artifactRoot,
      buildInputFingerprints: fingerprints,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    return { builder, artifactRoot };
  }

  test('an artifact from another revision is refused before a byte is copied', async () => {
    const wanted = identityFor('a'.repeat(40), { lockfile: 'f'.repeat(64) });
    const { builder, artifactRoot } = await packedWith(
      identityFor('c'.repeat(40), { lockfile: 'f'.repeat(64) }),
      { lockfile: 'f'.repeat(64) },
    );
    const releaseRoot = path.join(await scratch(), 'empty-candidate');

    const verdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: wanted.release,
    });

    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'release-identity-mismatch',
    });
    if (verdict.status !== 'refused') throw new Error('unreachable');
    /* Both revisions are named, because "something is wrong" is not actionable. */
    expect(verdict.detail).toContain('c'.repeat(40));
    expect(verdict.detail).toContain('a'.repeat(40));
    /* And nothing was written: a half-adopted candidate is unreadable afterwards. */
    expect(await readdir(releaseRoot).catch(() => null)).toBeNull();
    expect(builder.sha).toBeDefined();
  }, 180_000);

  test('the same revision built from other inputs is refused, and the input is named', async () => {
    const wanted = identityFor('a'.repeat(40), { lockfile: 'f'.repeat(64) });
    const { artifactRoot } = await packedWith(
      identityFor('a'.repeat(40), OTHER_INPUTS),
      OTHER_INPUTS,
    );

    const verdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot: path.join(await scratch(), 'empty-candidate'),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: wanted.release,
      expectedBuildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });

    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'release-identity-mismatch',
    });
    if (verdict.status !== 'refused') throw new Error('unreachable');
    /* The source matches, so the refusal is about inputs and says which one. */
    expect(verdict.detail).toContain('declared build inputs');
    expect(verdict.detail).toContain('the input lockfile differs');
  }, 180_000);

  /**
   * The list is checked against the digest the identity already commits to
   * before it is read. A rewritten list must not be able to invent a
   * reassuring answer, so a tampered one names nothing rather than lying.
   */
  test('a rewritten input list names nothing rather than being believed', async () => {
    const wanted = identityFor('a'.repeat(40), { lockfile: 'f'.repeat(64) });
    const { artifactRoot } = await packedWith(
      identityFor('a'.repeat(40), OTHER_INPUTS),
      OTHER_INPUTS,
    );
    const manifestFile = releaseArtifactManifestFile(artifactRoot);
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    manifest.buildInputFingerprints = { innocent: 'd'.repeat(64) };
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

    const verdict = await adoptReleaseArtifact({
      artifactRoot,
      releaseRoot: path.join(await scratch(), 'empty-candidate'),
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: wanted.release,
      expectedBuildInputFingerprints: { lockfile: 'f'.repeat(64) },
    });

    if (verdict.status !== 'refused') throw new Error('unreachable');
    expect(verdict.reason).toBe('release-identity-mismatch');
    expect(verdict.detail).not.toContain('innocent');
  }, 180_000);

  test('the matching artifact is adopted exactly as before', async () => {
    const wanted = identityFor('a'.repeat(40), { lockfile: 'f'.repeat(64) });
    const { artifactRoot } = await packedWith(wanted, { lockfile: 'f'.repeat(64) });
    const receiver = await createReleaseFixture();

    expect(
      await adoptReleaseArtifact({
        artifactRoot,
        releaseRoot: createReleaseLayout(receiver.options).releaseRoot,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: `bun-${Bun.version}`,
        expected: wanted.release,
        expectedBuildInputFingerprints: { lockfile: 'f'.repeat(64) },
      }),
    ).toMatchObject({ status: 'adopted' });
  }, 180_000);
});

/**
 * Two claims, two objects, neither borrowing the other's authority.
 *
 * The manifest says *these are the bytes that were packed*. It was being read
 * as though it also said *and they were checked*, which it never did: the
 * evidence line was written by hand as `mode: 'executed'` with an empty list of
 * gates and the sentence "gates ran on these exact bytes". Afterwards that
 * record is indistinguishable from a release where they actually ran.
 */
describe('an adopted artifact carries proof that gates ran on it', () => {
  async function packed(change: (releaseRoot: string) => Promise<void> = async () => {}) {
    const builder = await createReleaseFixture();
    const artifactRoot = path.join(await scratch(), 'artifact');
    await prepareRelease(builder.options);
    await change(createReleaseLayout(builder.options).releaseRoot);
    await packReleaseArtifact({
      identity,
      artifactRoot,
      gates: await executedGatesFor({
        project: builder.options.project,
        releaseRoot: createReleaseLayout(builder.options).releaseRoot,
        plan: builder.options.plan,
      }),
    });
    return artifactRoot;
  }

  const adopt = (artifactRoot: string, releaseRoot: string) =>
    adoptReleaseArtifact({
      artifactRoot,
      releaseRoot,
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
      expected: identity.release,
    });

  test('an artifact with no receipt is refused, checksums notwithstanding', async () => {
    const artifactRoot = await packed();
    await rm(path.join(artifactRoot, 'artifact-gate-receipt.json'));
    const releaseRoot = path.join(await scratch(), 'candidate');

    const verdict = await adopt(artifactRoot, releaseRoot);

    expect(verdict).toMatchObject({
      status: 'refused',
      reason: 'artifact-gate-receipt-missing',
    });
    /* Refused before the bytes are read, so an unusable artifact costs nothing. */
    expect(await readdir(releaseRoot).catch(() => null)).toBeNull();
  }, 180_000);

  test("a receipt from a neighbouring build is refused, not read as this one's", async () => {
    const artifactRoot = await packed();
    const receiptFile = path.join(artifactRoot, 'artifact-gate-receipt.json');
    const receipt = JSON.parse(await readFile(receiptFile, 'utf8'));
    /* Every field parses, the gates are real, the bytes they covered are elsewhere. */
    receipt.artifactDigest = 'c'.repeat(64);
    await writeFile(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);

    expect(
      await adopt(artifactRoot, path.join(await scratch(), 'candidate')),
    ).toMatchObject({ status: 'refused', reason: 'artifact-gate-receipt-foreign' });
  }, 180_000);

  /*
   * The identity is the revision, its declared inputs and the platform; it is not the bytes. Two
   * builds of one revision that differ in a file share it, so a receipt of the build the gates ran
   * on used to pass for the build that was delivered.
   */
  test('the receipt of one build is refused for another build of the same identity', async () => {
    const first = await packed();
    const second = await packed(async (releaseRoot) => {
      await appendFile(path.join(releaseRoot, 'build-output'), 'not reproducible\n');
    });
    const firstManifest = JSON.parse(
      await readFile(releaseArtifactManifestFile(first), 'utf8'),
    );
    const secondManifest = JSON.parse(
      await readFile(releaseArtifactManifestFile(second), 'utf8'),
    );
    /* The same identity, different bytes: the case the identity alone cannot tell apart. */
    expect(secondManifest.identity.digest).toBe(firstManifest.identity.digest);
    expect(secondManifest.contentDigest).not.toBe(firstManifest.contentDigest);
    const receiptFile = 'artifact-gate-receipt.json';
    expect(
      JSON.parse(await readFile(path.join(first, receiptFile), 'utf8')).contentDigest,
    ).toBe(firstManifest.contentDigest);
    await writeFile(
      path.join(second, receiptFile),
      await readFile(path.join(first, receiptFile)),
    );

    expect(await adopt(second, path.join(await scratch(), 'candidate'))).toMatchObject({
      status: 'refused',
      reason: 'artifact-gate-receipt-content-mismatch',
    });
    /* The receipt beside its own bytes is accepted. */
    expect(await adopt(first, path.join(await scratch(), 'candidate'))).toMatchObject({
      status: 'adopted',
    });
  }, 180_000);

  test('a receipt written before it named the files cannot be accepted for new bytes', async () => {
    const artifactRoot = await packed();
    const receiptFile = path.join(artifactRoot, 'artifact-gate-receipt.json');
    const { contentDigest: _historical, ...receipt } = JSON.parse(
      await readFile(receiptFile, 'utf8'),
    );
    await writeFile(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);

    expect(
      await adopt(artifactRoot, path.join(await scratch(), 'candidate')),
    ).toMatchObject({
      status: 'refused',
      reason: 'artifact-gate-receipt-content-unbound',
    });
    /* It is still read as written, so a past release keeps its evidence. */
    expect((await readArtifactGateReceipt(artifactRoot))?.contentDigest).toBeUndefined();
  }, 180_000);

  /*
   * The evidence named the tree the gates ran in, and a path is the same after a file in it
   * changed: the packer then wrote a receipt for bytes no gate ran on. The run now vouches for
   * the outputs it names with their digest when it ends, and the packer refuses other bytes.
   */
  test('an output changed after the gates is refused, and so is evidence that vouches for no outputs', async () => {
    const builder = await createReleaseFixture();
    await prepareRelease(builder.options);
    const releaseRoot = createReleaseLayout(builder.options).releaseRoot;
    const gates = await executedGatesFor({
      project: builder.options.project,
      releaseRoot,
      plan: builder.options.plan,
    });
    expect(gates.outputs?.names).toEqual(['build-output']);
    await appendFile(path.join(releaseRoot, 'build-output'), 'changed after the gates\n');
    const pack = async (evidence: typeof gates) =>
      packReleaseArtifact({
        identity,
        artifactRoot: path.join(await scratch(), 'artifact'),
        gates: evidence,
      });
    await expect(pack(gates)).rejects.toThrow('artifact-gate-evidence-outputs-changed');
    /* Gates run again on the bytes as they now are vouch for them. */
    const again = await executedGatesFor({
      project: builder.options.project,
      releaseRoot,
      plan: builder.options.plan,
    });
    await expect(pack(again)).resolves.toMatchObject({ schema: 'portable-artifact/v1' });
    /* A run without a plan vouches for no outputs, so there is nothing it could be packed from. */
    const unbound = await executeEveryReleaseGate({
      project: builder.options.project,
      projectRoot: releaseRoot,
    });
    expect(unbound.outputs).toBeNull();
    await expect(pack(unbound)).rejects.toThrow('artifact-gate-evidence-outputs-unbound');
  }, 180_000);

  test('the receipt is not one of the bytes it describes', async () => {
    const artifactRoot = await packed();
    const receiver = await createReleaseFixture();

    /* Neither metadata file may register as an extra file in the artifact. */
    expect(
      await adopt(artifactRoot, createReleaseLayout(receiver.options).releaseRoot),
    ).toMatchObject({ status: 'adopted' });
  }, 180_000);

  /**
   * The half of the receipt that was still a claim.
   *
   * The gate list arrived as `string[]` from whoever was packing, and the
   * receipt was written from it. So `['release:check']` typed beside the call
   * produced a file the receiving node reads as proof — structured, digest-
   * bound, and about nothing. These two are the cases that used to pass.
   */
  test('a gate list nobody ran is refused, however well-formed it looks', async () => {
    const builder = await createReleaseFixture();
    const releaseRoot = createReleaseLayout(builder.options).releaseRoot;
    await prepareRelease(builder.options);

    await expect(
      packReleaseArtifact({
        identity,
        artifactRoot: path.join(await scratch(), 'artifact'),
        gates: {
          gates: ['release:check'],
          projectRoot: releaseRoot,
          completedAt: new Date().toISOString(),
          declarationDigest: '0'.repeat(64),
          outputs: null,
        },
      }),
    ).rejects.toThrow(/artifact-gate-evidence-unsealed/);
  }, 180_000);

  test('the evidence names the real gates and says this node ran none', async () => {
    const artifactRoot = await packed();
    const receiver = await createReleaseFixture();
    const adoption = await adopt(
      artifactRoot,
      createReleaseLayout(receiver.options).releaseRoot,
    );

    if (adoption.status !== 'adopted') throw new Error('unreachable');
    expect(adoption.receipt.gates).toEqual(['fixture-gate']);
    expect(adoption.receipt.artifactDigest).toBe(identity.digest);
    expect(describeArtifactGateReceipt(adoption.receipt)).toContain('1 gate(s) passed');
    /* The sentence an operator reads never claims this machine ran them. */
    expect(describeArtifactGateReceipt(adoption.receipt)).toContain(
      'these bytes are the bytes they covered',
    );
  }, 180_000);
});

/**
 * The rule, rather than one instance of it.
 *
 * `mode: 'executed'` with nothing in `gates` is the shape the defect took, and
 * it is cheap to forbid outright: any future path that reaches for it is
 * claiming a run it cannot name.
 */
test('no source writes executed gate evidence with an empty gate list', async () => {
  const sources = await Array.fromAsync(
    new Bun.Glob('**/*.ts').scan({
      cwd: path.join(import.meta.dir, '../src'),
      absolute: true,
    }),
  );
  const offenders: string[] = [];
  for (const file of sources) {
    const text = await readFile(file, 'utf8');
    /* An `executed` literal whose gates come from a value that can be empty. */
    if (/mode:\s*'executed'[\s\S]{0,400}?gates:\s*\[\s*\]/.test(text)) {
      offenders.push(path.basename(file));
    }
  }
  expect(offenders).toEqual([]);
});
