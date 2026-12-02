import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from '../exact-mode-file.ts';
import { isMissing } from '../fs-presence.ts';
import {
  type ReleaseOriginEvidence,
  ReleaseOriginEvidenceSchema,
} from '../release-origin-contract.ts';
import {
  materializeReleaseOriginSuite,
  releaseOriginEvidence,
  verifyReleaseOriginSuite,
} from '../release-origin-materialize.ts';
import { readReleaseOrigin } from '../release-origin-read.ts';
import {
  releaseOriginSidecarPath,
  type SuiteVerificationResult,
  verifyDevKitSuite,
} from '../suite.ts';

interface FetchedSuite {
  tag: string;
  manifestPath: string;
  staging: string;
  suite: SuiteVerificationResult;
  origin: ReleaseOriginEvidence;
}

/**
 * Why the origin refused, in the words of the refusal rather than its label.
 *
 * The message used to be the status and nothing else, which threw away every
 * field the outcome carried — the two digests, the version, the moment of
 * expiry — and left the caller with a name for their problem and no way to act
 * on it.
 *
 * `digest-mismatch` earns a sentence of its own because the mistake behind it
 * is almost always the same and is invited by the layout: the first document a
 * consumer opens is `channels/<channel>.json`, which carries `releaseDigest`
 * and `receiptDigest` and no suite digest at all. Passing the digest that is
 * there is the natural move, and the refusal is correct — so the refusal is
 * the only place that can say the suite digest lives in
 * `releases/<version>.json`. One consumer lost a cycle to exactly that.
 */
function describeOriginRefusal(
  outcome: { status: string } & Record<string, unknown>,
): string {
  const detail = Object.entries(outcome)
    .filter(([key, value]) => key !== 'status' && typeof value === 'string')
    .map(([key, value]) => `${key} ${String(value)}`)
    .join(', ');
  const where =
    outcome.status === 'digest-mismatch'
      ? ' — `--digest` takes `suiteDigest` from `releases/<version>.json`; the channel document carries `releaseDigest` and `receiptDigest`, which are different values'
      : '';
  return `${outcome.status}${detail === '' ? '' : `: ${detail}`}${where}`;
}

export async function resolveLatestOriginSuiteTag(input: {
  originRoot: string;
  publicKeyPem: string;
  expectedSuiteDigest?: string;
}): Promise<string> {
  const outcome = await readReleaseOrigin(input);
  if (outcome.status !== 'ok') {
    throw new Error(
      `Internal release origin refused stable: ${describeOriginRefusal(outcome)}`,
    );
  }
  return `v${outcome.manifest.version}`;
}

/**
 * Write the verified provenance beside the suite — only when somebody will read it.
 *
 * It exists for the maintainer's two-command flow: `consumer:fetch` verifies the
 * signature and the digest, `consumer:update` writes the consumer's receipt, and
 * without this file the second command has nothing but `releaseOrigin: null`.
 *
 * It used to be written on every fetch, including the consumer CLI's, where
 * nothing reads it — and there it was actively harmful. A suite directory holds
 * only its declared assets. Historical three-package updaters enumerated seven
 * files and refused the extra origin entry. So the
 * consumer whose updater predates it got one working run and then a refusal
 * saying the directory held something other than the verified suite, about the
 * bytes that updater had itself just downloaded and verified. It reads as
 * tampering. And the updater that refuses is, by construction, exactly the one
 * being replaced by the upgrade it is blocking.
 */
async function recordFetchedOrigin(
  manifestPath: string,
  origin: ReleaseOriginEvidence,
): Promise<void> {
  await writeFileExactMode(
    releaseOriginSidecarPath(manifestPath),
    `${JSON.stringify(ReleaseOriginEvidenceSchema.parse(origin), null, 2)}\n`,
    { mode: 0o644 },
  );
}

/**
 * What is in a staging directory that is not the suite that was asked for.
 *
 * One sentence covered every case, and two of them are not the same problem at
 * all: a directory holding a perfectly good suite of the wrong version is a
 * stale staging path, while a directory holding unreadable bytes is the thing
 * the refusal exists for. Told the first as if it were the second, a reader
 * goes looking for an integrity problem that is not there.
 */
function describeForeignStaging(input: {
  staging: string;
  tag: string;
  entries: number;
  present: { version: string; suiteDigest: string } | null;
  expectedVersion: string;
  expectedSuiteDigest?: string | undefined;
}): string {
  const where = `${input.staging} (${input.entries} existing entr${input.entries === 1 ? 'y' : 'ies'})`;
  if (input.present && input.present.version !== input.expectedVersion) {
    return `Staging directory holds a verified suite of another version: ${where} holds ${input.present.version}, and ${input.tag} was requested. Remove it or pass another staging path.`;
  }
  if (input.present) {
    return `Staging directory holds a verified ${input.present.version} suite whose digest is not the one required: ${where} holds ${input.present.suiteDigest}, and ${input.expectedSuiteDigest} was required. Remove it or pass another staging path.`;
  }
  return `Staging directory holds something that is not a readable ${input.tag} suite: ${where}. Remove it or pass another staging path.`;
}

/**
 * The suite a staging directory actually holds, whatever was asked for.
 *
 * Verification is anchored on the manifest name of the *requested* version, so
 * a directory holding a perfectly good suite of some other version verifies as
 * nothing at all — and the refusal then reports unreadable bytes about bytes
 * that read fine. Finding the manifest that is there is what lets the two cases
 * be told apart. Exactly one, because two suite manifests in one directory is
 * the ambiguity the exact-suite file contract exists to prevent.
 */
async function suitePresentIn(
  staging: string,
  entries: readonly string[],
): Promise<{ version: string; suiteDigest: string } | null> {
  const manifests = entries.filter((entry) =>
    /^stitchdevkit-\d+\.\d+\.\d+\.manifest\.json$/u.test(entry),
  );
  const only = manifests.length === 1 ? manifests[0] : undefined;
  if (!only) return null;
  // tolerates: a staged manifest that does not verify; it names no suite, and the refusal for that directory says it holds something that is not a readable suite.
  const verified = await verifyDevKitSuite(path.join(staging, only)).catch(() => null);
  return verified
    ? { version: verified.version, suiteDigest: verified.suiteDigest }
    : null;
}

/**
 * Copy one suite from the signed origin into staging and verify its bytes before anything installs it.
 *
 * Fetching stays outside the update transaction on purpose: that transaction
 * rolls back byte for byte, and a read of the origin inside it would introduce
 * failures a rollback cannot undo.
 *
 * The signed origin is the only place a suite comes from. The GitHub Release
 * used to be a second one, but a public release holds the signed npm archive and
 * its checksums, never a suite manifest, so a download from it could only fail
 * after the transfer, on a file it did not have.
 */
export async function fetchSuite(input: {
  tag: string;
  staging?: string;
  originRoot: string;
  publicKeyPem: string;
  expectedSuiteDigest?: string;
  /**
   * Leave the verified provenance beside the suite for a second command to read.
   *
   * Off by default, because the only readers are this repository's own
   * maintainer scripts and the file is refused by every updater older than the
   * release that introduced it.
   */
  recordOrigin?: boolean;
}): Promise<FetchedSuite> {
  const version = input.tag.startsWith('v') ? input.tag.slice(1) : input.tag;
  const staging = path.resolve(input.staging ?? path.join('/tmp', `devkit-${input.tag}`));

  /*
   * A suite directory holds exactly one version, so fetching into a consumer's
   * vendor directory would break verification of both the incoming suite and
   * the installed one. Only the transaction writes to vendor.
   */
  if (
    path.basename(staging) === 'stitchdevkit' ||
    staging.includes(`${path.sep}vendor${path.sep}`)
  ) {
    throw new Error(
      `Refusing to fetch into a vendor directory: ${staging}. Fetch into staging; the updater publishes to vendor.`,
    );
  }

  const internal = await readReleaseOrigin({
    originRoot: input.originRoot,
    publicKeyPem: input.publicKeyPem,
    version,
    ...(input.expectedSuiteDigest
      ? { expectedSuiteDigest: input.expectedSuiteDigest }
      : {}),
  });
  if (internal.status !== 'ok') {
    throw new Error(`Internal release origin refused ${input.tag}: ${internal.status}`);
  }
  const manifestPath = path.join(staging, internal.manifest.suiteManifest.name);
  const existing: string[] = await readdir(staging).catch((error: unknown) => {
    if (isMissing(error)) {
      return [];
    }
    throw error;
  });
  if (existing.length > 0) {
    /*
     * A dry run fetches into the same default staging an apply would use, so a
     * non-empty directory is the normal state between the two phases — not an
     * error. If what is there verifies as exactly the requested suite, it is
     * byte-for-byte what a fresh copy would produce, and copying it again adds
     * nothing. Anything else keeps the refusal: a directory holding foreign or
     * tampered content must never be adopted. Without the requested manifest there is
     * nothing of that suite to verify, and the verifier's answer would be about one
     * missing file; what is there is said instead.
     */
    const staged = existing.includes(path.basename(manifestPath))
      ? await verifyReleaseOriginSuite({
          destination: staging,
          manifest: internal.manifest,
        })
      : null;
    if (
      staged &&
      staged.version === version &&
      (!input.expectedSuiteDigest || staged.suiteDigest === input.expectedSuiteDigest)
    ) {
      const origin = releaseOriginEvidence(internal.manifest);
      if (input.recordOrigin) await recordFetchedOrigin(manifestPath, origin);
      return { tag: input.tag, manifestPath, staging, suite: staged, origin };
    }
    throw new Error(
      describeForeignStaging({
        staging,
        tag: input.tag,
        entries: existing.length,
        present: staged
          ? { version: staged.version, suiteDigest: staged.suiteDigest }
          : await suitePresentIn(staging, existing),
        expectedVersion: version,
        expectedSuiteDigest: input.expectedSuiteDigest,
      }),
    );
  }

  // Atomic rename also replaces an empty staging directory. Removing it
  // separately would race a concurrent publisher of the same signed suite.
  const materialized = await materializeReleaseOriginSuite({
    destination: staging,
    manifest: internal.manifest,
    objectPaths: internal.objectPaths,
  });
  if (input.recordOrigin) {
    await recordFetchedOrigin(materialized.manifestPath, materialized.evidence);
  }
  return {
    tag: input.tag,
    manifestPath: materialized.manifestPath,
    staging,
    suite: await verifyDevKitSuite(materialized.manifestPath),
    origin: materialized.evidence,
  };
}
