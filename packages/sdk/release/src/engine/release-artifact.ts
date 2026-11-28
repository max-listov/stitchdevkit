import { randomUUID } from 'node:crypto';
import {
  copyFile,
  cp,
  link,
  lstat,
  mkdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  canonicalDigest,
  mkdirExactMode,
  orNullWhenAbsent,
  readTextOrNull,
  writeFileExactMode,
} from '../../../src/index.ts';
import {
  type ArtifactGateReceipt,
  ArtifactGateReceiptSchema,
  judgeArtifactGateReceipt,
} from '../artifact/artifact-gate-receipt.ts';
import { gatedOutputsDigest } from '../artifact/gated-outputs.ts';
import {
  type ArtifactFileSource,
  type ArtifactIdentity,
  type PortableArtifact,
  PortableArtifactSchema,
  packPortableArtifact,
  verifyPortableArtifact,
} from '../artifact/hermetic-artifact.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site.ts';
import { type ExecutedGateEvidence, sealed } from '../plan/gate-execution.ts';
import { buildInputDigest, type ReleaseIdentity } from '../release/identity.ts';

/**
 * The receipt is about these bytes, and it was minted rather than written.
 *
 * The evidence is the one statement of what is packed: the tree the gates ran in, the outputs
 * of the plan they ran for and those outputs' bytes when the run ended. The packer takes all
 * three from it rather than beside it, so there is no second list to disagree with the first.
 * What is left to refuse is a plausible object nobody minted, a run without a plan (it vouches
 * for no outputs) and a plan with none.
 */
function vouchedOutputs(evidence: ExecutedGateEvidence): {
  readonly names: readonly string[];
  readonly digest: string;
} {
  if (!sealed(evidence)) {
    throw new Error(
      'artifact-gate-evidence-unsealed: gate evidence must come from the run that executed the gates, not from a value assembled by the caller',
    );
  }
  if (evidence.outputs === null || evidence.outputs.names.length === 0)
    throw new Error(
      'artifact-gate-evidence-outputs-unbound: the gates ran without a release plan that names outputs, so they vouch for no bytes to pack; run them with the plan',
    );
  return evidence.outputs;
}

/** The outputs are the bytes the gate run ended with, read before and again after they are copied. */
async function assertOutputsUnchanged(
  releaseRoot: string,
  vouched: { readonly names: readonly string[]; readonly digest: string },
  moment: string,
): Promise<void> {
  const now = await gatedOutputsDigest(releaseRoot, vouched.names);
  if (now !== vouched.digest)
    throw new Error(
      `artifact-gate-evidence-outputs-changed: the outputs ${moment} hash to ${now}, the gates ended on ${vouched.digest}; run the gates again on these bytes`,
    );
}

/**
 * The half that made the rest of hermeticity a claim about a library.
 *
 * The engine built on the target machine, which meant the build ran twice:
 * proven on one machine, shipped, built again on production and checked again.
 * Production served a second, unproven build while the evidence belonged to
 * bytes that were not there. The form, the identity and the verifier all existed
 * — nothing carried the bytes.
 *
 * This carries them. A candidate prepared from an artifact runs no gate and no
 * build: it verifies what arrived against the manifest that travelled with it,
 * and if anything moved in transit it refuses by name.
 */
const MANIFEST = 'portable-artifact.json';
const GATE_RECEIPT = 'artifact-gate-receipt.json';

/*
 * The two files the artifact carries *about* itself rather than *as* itself.
 * They are excluded from verification together, because a description of the
 * bytes cannot be one of the bytes it describes.
 */
const ARTIFACT_METADATA_FILES: readonly string[] = [MANIFEST, GATE_RECEIPT];

export function releaseArtifactManifestFile(artifactRoot: string): string {
  return path.join(artifactRoot, MANIFEST);
}

export function releaseArtifactGateReceiptFile(artifactRoot: string): string {
  return path.join(artifactRoot, GATE_RECEIPT);
}

/**
 * The outputs the gates vouched for, described so another node can prove them: taken from the
 * tree the gates ran in, only those outputs and only with the bytes the run ended with.
 */
export async function packReleaseArtifact(input: {
  identity: ArtifactIdentity;
  artifactRoot: string;
  /** The declared inputs behind the identity, so a mismatch can name one. */
  buildInputFingerprints?: Readonly<Record<string, string>> | undefined;
  /**
   * Evidence that the gates ran on these bytes, on this node, just now — and which bytes:
   * the tree, the outputs and their digest are read from it.
   *
   * Required, because an artifact travels precisely so that the receiving node
   * does not run them — and a receiving node that cannot see they ran anywhere
   * has no evidence at all, only checksums.
   *
   * Not a list of ids: a list is something a caller writes, and a receipt built
   * from one says "passed" about gates nobody ran. This is minted by the
   * function that runs them and is refused if it was not.
   */
  gates: ExecutedGateEvidence;
  completedAt?: string | undefined;
}): Promise<PortableArtifact> {
  const vouched = vouchedOutputs(input.gates);
  const releaseRoot = input.gates.projectRoot;
  await assertOutputsUnchanged(releaseRoot, vouched, 'before packing');
  await rm(input.artifactRoot, { recursive: true, force: true });
  await mkdirExactMode(input.artifactRoot, { mode: 0o750, recursive: true });
  for (const output of vouched.names) {
    const source = path.join(releaseRoot, output);
    const present = await orNullWhenAbsent(() => stat(source));
    if (!present) throw new Error(`release-artifact-output-missing: ${output}`);
    const destination = path.join(input.artifactRoot, output);
    await mkdir(path.dirname(destination), { recursive: true });
    /*
     * Symlinks are dereferenced on the way in and refused on the way out: an
     * artifact that points somewhere is not an artifact that contains something.
     */
    await cp(source, destination, { recursive: true, dereference: true });
  }
  await assertOutputsUnchanged(releaseRoot, vouched, 'after they were copied');
  const manifest = await packPortableArtifact({
    artifactRoot: input.artifactRoot,
    identity: input.identity,
    ...(input.buildInputFingerprints
      ? { buildInputFingerprints: input.buildInputFingerprints }
      : {}),
  });
  const receipt = ArtifactGateReceiptSchema.parse({
    schema: 'artifact-gate-receipt/v1',
    artifactDigest: input.identity.digest,
    contentDigest: manifest.contentDigest,
    gates: [...new Set(input.gates.gates)].sort(),
    ranOn: {
      platform: process.platform,
      arch: process.arch,
      runtimeVersion: `bun-${Bun.version}`,
    },
    completedAt: input.completedAt ?? new Date().toISOString(),
  });
  await writeFileExactMode(
    releaseArtifactGateReceiptFile(input.artifactRoot),
    `${JSON.stringify(receipt, null, 2)}\n`,
    { mode: 0o640 },
  );
  await writeFileExactMode(
    releaseArtifactManifestFile(input.artifactRoot),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o640 },
  );
  return manifest;
}

export async function readReleaseArtifactManifest(
  artifactRoot: string,
): Promise<PortableArtifact> {
  const raw = await readTextOrNull(releaseArtifactManifestFile(artifactRoot));
  if (raw === null) {
    throw new Error(`release-artifact-manifest-missing: ${artifactRoot}`);
  }
  return PortableArtifactSchema.parse(JSON.parse(raw));
}

export async function readArtifactGateReceipt(
  artifactRoot: string,
): Promise<ArtifactGateReceipt | null> {
  const raw = await readTextOrNull(releaseArtifactGateReceiptFile(artifactRoot));
  return raw === null ? null : ArtifactGateReceiptSchema.parse(JSON.parse(raw));
}

type ReleaseArtifactAdoption =
  | { status: 'adopted'; manifest: PortableArtifact; receipt: ArtifactGateReceipt }
  | { status: 'refused'; reason: string; detail: string };

/**
 * Which declared input the two identities disagree about, when they can say.
 *
 * The map travelling with the artifact is checked against the digest the
 * identity already commits to before it is read, so a rewritten list cannot
 * invent a reassuring answer. Given an artifact that carries no map — or one
 * that does not match its own digest — the answer is honestly nothing, and the
 * refusal falls back to the digests.
 */
function divergingBuildInput(
  manifest: PortableArtifact,
  expectedFingerprints: Readonly<Record<string, string>> | undefined,
): string | null {
  const declared = manifest.buildInputFingerprints;
  if (!expectedFingerprints || Object.keys(declared).length === 0) return null;
  if (buildInputDigest(declared) !== manifest.identity.release.inputDigest) return null;
  const ids = [
    ...new Set([...Object.keys(declared), ...Object.keys(expectedFingerprints)]),
  ].sort();
  return ids.find((id) => declared[id] !== expectedFingerprints[id]) ?? null;
}

/**
 * Is this the artifact that was asked for, rather than merely an intact one?
 *
 * Asked before a single byte is copied. A refusal that happens after the
 * outputs are in place leaves a candidate half-built from the wrong revision,
 * and the next thing to read that directory cannot tell what it is looking at.
 */
function foreignReleaseIdentity(input: {
  manifest: PortableArtifact;
  expected: ReleaseIdentity;
  expectedBuildInputFingerprints?: Readonly<Record<string, string>> | undefined;
}): { reason: string; detail: string } | null {
  const declared = input.manifest.identity.release;
  if (declared.digest === input.expected.digest) return null;
  const half =
    declared.sha !== input.expected.sha
      ? `source ${declared.sha} against ${input.expected.sha}`
      : `declared build inputs ${declared.inputDigest} against ${input.expected.inputDigest}`;
  const named = divergingBuildInput(input.manifest, input.expectedBuildInputFingerprints);
  return {
    reason: 'release-identity-mismatch',
    detail: `artifact was built from ${half}${named ? `; the input ${named} differs` : ''}`,
  };
}

/**
 * Put the arrived bytes into the candidate, having proved they are the ones
 * that were built and checked — *and* the ones that were asked for.
 *
 * Verifying the bytes answers "are these the bytes that were packed". It does
 * not answer "are these the bytes we wanted", and adoption is the second
 * question. Without it an artifact that is honestly built, honestly signed and
 * from an entirely different revision lands in the candidate of this SHA, and
 * everything downstream agrees: the manifest is intact, the platform matches,
 * the processes come up. Production then serves other code under the name of
 * this commit.
 *
 * Nothing here installs, compiles, bundles or fetches — that is the whole
 * difference between this and building again.
 *
 * Identity and the gate receipt are both judged before any byte is read: an
 * artifact this node cannot use should cost it nothing, and the description of
 * the bytes is deliberately not one of the bytes it describes, so both metadata
 * files are dropped from the tree the verifier is pointed at.
 */
interface ReleaseArtifactVerificationInput {
  artifactRoot: string;
  platform: string;
  arch: string;
  runtimeVersion: string;
  /** The release starts no process here, so an artifact made for any machine is its own. */
  runsNothing?: boolean;
  /** The identity this node computed for the release it is preparing. */
  expected: ReleaseIdentity;
  expectedEvidence?: { contentDigest: string; gateReceiptDigest: string };
  /** The inputs behind that identity, so a mismatch can be named rather than only detected. */
  expectedBuildInputFingerprints?: Readonly<Record<string, string>> | undefined;
  /** Whether names differing only by case are one file in this directory; probed by default. */
  caseInsensitive?: ((directory: string) => Promise<boolean>) | undefined;
  /**
   * A release this node already has, whose files stand for the ones that did not travel: the
   * transport sends only what the node does not hold. Absent, every file must have travelled.
   */
  heldRoot?: string | null | undefined;
}

/**
 * Whether two names that differ only by case are one file here, asked of the filesystem itself.
 *
 * APFS and HFS+ are case-insensitive by default and can be formatted otherwise, and a Linux
 * filesystem can be made insensitive per directory, so the operating system's name answers
 * nothing: a file is written under one spelling and looked up under the other.
 */
export async function directoryIsCaseInsensitive(directory: string): Promise<boolean> {
  const name = `.DevKit-Case-Probe-${randomUUID()}`;
  const written = path.join(directory, name);
  await writeFile(written, '');
  try {
    await stat(path.join(directory, name.toLowerCase()));
    return true;
  } catch (error) {
    /* Only an absent other spelling answers "sensitive"; any other failure is not an answer. */
    if (isMissing(error)) return false;
    throw error;
  } finally {
    await rm(written, { force: true });
  }
}

/**
 * The manifest paths that are one name to a case-insensitive filesystem, in groups. APFS also
 * treats the composed and decomposed spellings of a character as one name, so the fold
 * normalizes before it lowers.
 */
export function caseCollisions(paths: readonly string[]): string[][] {
  const byFolded = new Map<string, string[]>();
  for (const file of paths) {
    const folded = file.normalize('NFD').toLowerCase();
    byFolded.set(folded, [...(byFolded.get(folded) ?? []), file]);
  }
  return [...byFolded.values()].filter((group) => group.length > 1);
}

/** Read compatibility and producer evidence without changing a candidate. */
export async function verifyReleaseArtifact(
  input: ReleaseArtifactVerificationInput,
): Promise<ReleaseArtifactAdoption> {
  return withVerifiedReleaseArtifact(input, async () => {});
}

/**
 * The release of this node whose files may stand for ones an artifact did not carry: the one its
 * link names, unless that is the release being delivered — a release is not filled from itself.
 */
export async function releaseHeldByNode(
  runtimeRoot: string,
  sha: string,
): Promise<string | null> {
  const current = await orNullWhenAbsent(() =>
    realpath(path.join(runtimeRoot, RELEASE_CURRENT_LINK)),
  );
  return current === null || path.basename(current) === sha ? null : current;
}

/**
 * How many bytes adopting an artifact writes into a new release, before any of it is read.
 *
 * A release that runs nothing shares the files the serving release holds, so only the others are
 * written; beside a process every file is a copy. Held is judged here by path and length alone —
 * this is the prediction a space check is made from, and the proof by digest comes with adoption.
 */
export async function artifactBytesToWrite(input: {
  artifactRoot: string;
  heldRoot: string | null;
  runsNothing: boolean;
}): Promise<number> {
  const manifest = await readReleaseArtifactManifest(input.artifactRoot);
  let bytes = 0;
  for (const file of manifest.files) {
    const held =
      input.runsNothing && input.heldRoot !== null
        ? await orNullWhenAbsent(() => lstat(path.join(input.heldRoot ?? '', file.path)))
        : null;
    if (!(held?.isFile() && held.size === file.bytes)) bytes += file.bytes;
  }
  return bytes;
}

/**
 * Whether a held file may be one file with the release that already has it.
 *
 * Only where nothing runs: a release of files is read by a server and written by nobody, so two
 * releases can name the same bytes and removing either leaves the other whole. Beside a process
 * the release gets its own copy, because a program may write where it was started.
 */
async function placeArtifactFile(
  source: ArtifactFileSource,
  destination: string,
  share: boolean,
): Promise<void> {
  if (source.from === 'held' && share) {
    try {
      await link(source.file, destination);
      return;
    } catch (error) {
      /* tolerates: a filesystem that cannot link here (another device, a link limit) gets a copy. */
      if (!(error instanceof Error && 'code' in error)) throw error;
      if (error.code !== 'EXDEV' && error.code !== 'EMLINK' && error.code !== 'EPERM')
        throw error;
    }
  }
  await copyFile(source.file, destination);
}

export async function adoptReleaseArtifact(
  input: ReleaseArtifactVerificationInput & { releaseRoot: string },
): Promise<ReleaseArtifactAdoption> {
  return withVerifiedReleaseArtifact(input, async (sources) => {
    for (const source of sources) {
      const destination = path.join(input.releaseRoot, source.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await rm(destination, { recursive: true, force: true });
      await placeArtifactFile(source, destination, input.runsNothing === true);
    }
  });
}

async function withVerifiedReleaseArtifact(
  input: ReleaseArtifactVerificationInput,
  action: (sources: readonly ArtifactFileSource[]) => Promise<void>,
): Promise<ReleaseArtifactAdoption> {
  const manifest = await readReleaseArtifactManifest(input.artifactRoot);
  const foreign = foreignReleaseIdentity({
    manifest,
    expected: input.expected,
    ...(input.expectedBuildInputFingerprints
      ? { expectedBuildInputFingerprints: input.expectedBuildInputFingerprints }
      : {}),
  });
  if (foreign) return { status: 'refused', ...foreign };
  const gates = judgeArtifactGateReceipt({
    receipt: await readArtifactGateReceipt(input.artifactRoot),
    artifactDigest: manifest.identity.digest,
    contentDigest: manifest.contentDigest,
  });
  if (gates.status === 'refused') {
    return { status: 'refused', reason: gates.reason, detail: gates.detail };
  }
  const evidence = input.expectedEvidence;
  if (
    evidence &&
    (evidence.contentDigest !== manifest.contentDigest ||
      evidence.gateReceiptDigest !== canonicalDigest(gates.receipt))
  )
    return {
      status: 'refused',
      reason: 'confirmed-artifact-changed',
      detail: 'the content or gate receipt differs from the confirmed installation',
    };
  /*
   * Written to a case-insensitive directory, two such files become one, and the verifier then
   * reports a digest mismatch: safe, and unreadable. Asked first, it is named.
   */
  const collisions = caseCollisions(manifest.files.map((file) => file.path));
  if (
    collisions.length > 0 &&
    (await (input.caseInsensitive ?? directoryIsCaseInsensitive)(
      path.dirname(path.resolve(input.artifactRoot)),
    ))
  )
    return {
      status: 'refused',
      reason: 'case-colliding-paths',
      detail: `the artifact holds paths that differ only by case (${collisions.map((group) => group.join(' / ')).join('; ')}), and this host's filesystem stores them as one file; build the artifact without such paths`,
    };
  /*
   * The tree is verified where it arrived. It used to be copied beside itself first, so that the
   * two files describing it could be removed from the copy: an artifact of several hundred
   * megabytes was written three times on the node to be read once.
   */
  const verdict = await verifyPortableArtifact({
    artifactRoot: input.artifactRoot,
    manifest,
    platform: input.platform,
    arch: input.arch,
    runtimeVersion: input.runtimeVersion,
    besides: ARTIFACT_METADATA_FILES,
    ...(input.heldRoot === undefined ? {} : { heldRoot: input.heldRoot }),
    ...(input.runsNothing === undefined ? {} : { runsNothing: input.runsNothing }),
  });
  if (verdict.status === 'refused') {
    return { status: 'refused', reason: verdict.reason, detail: verdict.detail };
  }
  await action(verdict.sources);
  return { status: 'adopted', manifest, receipt: gates.receipt };
}
