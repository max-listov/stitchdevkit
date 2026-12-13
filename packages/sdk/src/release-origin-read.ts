import path from 'node:path';
import { readdirOrEmpty } from './fs-presence.ts';
import { verifyReleaseOriginChannelStatement } from './release-origin-channel-identity.ts';
import {
  type ReleaseOriginChannelStatement,
  type ReleaseOriginReadOutcome,
  ReleaseOriginReadOutcomeSchema,
} from './release-origin-contract.ts';
import { releaseOriginKeyId } from './release-origin-identity.ts';
import {
  readOriginJson,
  readReleaseOriginRevocation,
  unreadableOutcome,
  verifyReleaseOriginManifestIdentity,
} from './release-origin-record.ts';
import { readHeldOriginReplicaReceipt } from './release-origin-replica-receipt.ts';
import {
  inspectOriginObject,
  originReleaseManifestPath,
  originStableManifestPath,
} from './release-origin-storage.ts';
import { releaseOriginSuiteMatches } from './release-origin-suite.ts';
import { readSuiteManifest } from './suite.ts';

/**
 * The revision this process has already verified on one origin, and its digest.
 *
 * The walk below proves that the published head is the end of a chain the owner
 * signed, statement by statement, from revision 1. It is the right proof and it
 * was being redone on every read: measured on a live node at channel revision
 * 260, one `readReleaseOrigin` cost 108.5 ms of which 101.4 ms was this walk —
 * 260 signature verifications over records that cannot change — and it grows by
 * roughly 0.4 ms with every release, forever. A node snapshot pays it twice,
 * through engine freshness and through the origin binding.
 *
 * Revision files are immutable and append-only by construction: a revision is
 * written once, under its own zero-padded number, and never rewritten. So a
 * chain verified to revision N with terminal digest D can be continued rather
 * than repeated — verifying N+1..M against D proves exactly what verifying
 * 1..M proves, because the link each statement carries is the digest of its
 * predecessor.
 *
 * What this changes, stated so nobody assumes otherwise: a historical statement
 * tampered with AFTER this process verified it is no longer detected by this
 * process. Before its first verification it is detected. Truncation of the
 * published prefix and an invalid head signature are always detected. A warm
 * reader also refuses replay below its verified memo; an owned replica receipt
 * retains that floor between processes. A cold root without a durable floor
 * cannot distinguish an uncommitted future suffix from a previously seen head.
 * The guarantee is therefore "verified once per process, then extended", not
 * "verified on every read", and a process that restarts re-earns the full one.
 * `historyVerifiedFrom` on the answer says which of the two happened, so a
 * caller that needs the full walk can see that it got it.
 *
 * A memo that disagrees with the chain is dropped and the whole chain is walked
 * once before answering, so a wrong memo can never make a healthy origin read
 * as corrupt.
 */
const verifiedChainHead = new Map<
  string,
  { revision: number; statementDigest: string }
>();

function chainMemoKey(originRoot: string, channel: string, publicKeyPem: string): string {
  return [path.resolve(originRoot), channel, releaseOriginKeyId(publicKeyPem)].join(
    '\u0000',
  );
}

export async function readReleaseOrigin(input: {
  originRoot: string;
  publicKeyPem: string;
  version?: string;
  expectedSuiteDigest?: string;
  now?: Date;
  signal?: AbortSignal;
}): Promise<ReleaseOriginReadOutcome> {
  input.signal?.throwIfAborted();
  const requestedVersion = input.version ?? null;
  const manifestPath = input.version
    ? originReleaseManifestPath(input.originRoot, input.version)
    : originStableManifestPath(input.originRoot);
  const head = await readOriginJson(manifestPath);
  if (head.status === 'absent') return { status: 'not-found', version: requestedVersion };
  if (head.status === 'unreadable') {
    return unreadableOutcome(
      requestedVersion,
      input.version ? 'release-manifest' : 'channel-head',
      head.reason,
    );
  }
  if (head.status === 'corrupt') {
    return { status: 'corrupt-manifest', version: requestedVersion };
  }
  const raw = head.value;
  let channel: ReleaseOriginChannelStatement | null = null;
  let manifestRaw: unknown = raw;
  /* Which revision the chain walk started at: 1 when the whole chain was proved here. */
  let verifiedFrom: number | null = null;
  if (!input.version) {
    const parsedChannel = verifyReleaseOriginChannelStatement({
      raw,
      publicKeyPem: input.publicKeyPem,
    });
    if (parsedChannel) {
      const receipt = await readHeldOriginReplicaReceipt(input.originRoot);
      if (
        receipt?.keyId === parsedChannel.producer.keyId &&
        receipt.channel === parsedChannel.channel &&
        parsedChannel.revision < Math.max(receipt.revision, receipt.highestRevisionSeen)
      )
        return { status: 'corrupt-manifest', version: parsedChannel.version };
      channel = parsedChannel;
      const revisionRoot = path.join(
        path.resolve(input.originRoot),
        'channels',
        parsedChannel.channel,
        'revisions',
      );
      const revisions = await readdirOrEmpty(revisionRoot);
      const revisionFiles = revisions
        .filter((entry) => /^\d{12}\.json$/.test(entry))
        .sort();
      // Revision append precedes the atomic head switch. An interrupted writer
      // can leave a future suffix; only the complete published prefix is authority.
      if (
        parsedChannel.revision > 10_000 ||
        revisionFiles.length < parsedChannel.revision ||
        revisionFiles
          .slice(0, parsedChannel.revision)
          .some(
            (file, index) => file !== `${(index + 1).toString().padStart(12, '0')}.json`,
          )
      ) {
        return { status: 'corrupt-manifest', version: parsedChannel.version };
      }
      const memoKey = chainMemoKey(
        input.originRoot,
        parsedChannel.channel,
        input.publicKeyPem,
      );
      const walk = async (
        from: number,
        carried: string | null,
      ): Promise<
        | { ok: true; terminalDigest: string | null }
        | { ok: false; unreadable?: { object: string; reason: string } }
      > => {
        let previousStatementDigest = carried;
        let immutableHeadDigest: string | null =
          from > parsedChannel.revision ? carried : null;
        for (let revision = from; revision <= parsedChannel.revision; revision += 1) {
          input.signal?.throwIfAborted();
          const expectedFile = `${revision.toString().padStart(12, '0')}.json`;
          if (revisionFiles[revision - 1] !== expectedFile) return { ok: false };
          const immutable = await readOriginJson(path.join(revisionRoot, expectedFile));
          if (immutable.status === 'unreadable') {
            return {
              ok: false,
              unreadable: {
                object: `channel-revision ${revision}`,
                reason: immutable.reason,
              },
            };
          }
          const statement = verifyReleaseOriginChannelStatement({
            raw: immutable.status === 'ok' ? immutable.value : undefined,
            publicKeyPem: input.publicKeyPem,
          });
          if (
            statement?.revision !== revision ||
            statement.channel !== parsedChannel.channel ||
            statement.previousStatementDigest !== previousStatementDigest
          ) {
            return { ok: false };
          }
          previousStatementDigest = statement.statementDigest;
          immutableHeadDigest = statement.statementDigest;
        }
        return { ok: true, terminalDigest: immutableHeadDigest };
      };
      const memo = verifiedChainHead.get(memoKey);
      if (memo && memo.revision > parsedChannel.revision)
        return { status: 'corrupt-manifest', version: parsedChannel.version };
      const resume =
        memo !== undefined &&
        memo.revision >= 1 &&
        memo.revision <= parsedChannel.revision
          ? memo
          : null;
      let historyVerifiedFrom = resume === null ? 1 : resume.revision + 1;
      let walked =
        resume === null
          ? await walk(1, null)
          : await walk(historyVerifiedFrom, resume.statementDigest);
      if (!walked.ok && resume !== null) {
        /* The memo disagreed with the chain. Forget it and prove the whole thing. */
        verifiedChainHead.delete(memoKey);
        historyVerifiedFrom = 1;
        walked = await walk(1, null);
      }
      if (!walked.ok) {
        verifiedChainHead.delete(memoKey);
        return walked.unreadable
          ? unreadableOutcome(
              parsedChannel.version,
              walked.unreadable.object,
              walked.unreadable.reason,
            )
          : { status: 'corrupt-manifest', version: parsedChannel.version };
      }
      const immutableHeadDigest = walked.terminalDigest;
      if (immutableHeadDigest !== parsedChannel.statementDigest) {
        verifiedChainHead.delete(memoKey);
        return { status: 'corrupt-manifest', version: parsedChannel.version };
      }
      verifiedChainHead.set(memoKey, {
        revision: parsedChannel.revision,
        statementDigest: immutableHeadDigest,
      });
      verifiedFrom = historyVerifiedFrom;
      const releaseManifest = await readOriginJson(
        originReleaseManifestPath(input.originRoot, parsedChannel.version),
      );
      if (releaseManifest.status === 'absent') {
        return {
          status: 'partial-publication',
          version: parsedChannel.version,
          object: 'release-manifest',
        };
      }
      if (releaseManifest.status === 'unreadable') {
        return unreadableOutcome(
          parsedChannel.version,
          'release-manifest',
          releaseManifest.reason,
        );
      }
      if (releaseManifest.status === 'corrupt') {
        return { status: 'corrupt-manifest', version: parsedChannel.version };
      }
      manifestRaw = releaseManifest.value;
    }
  }
  const validated = verifyReleaseOriginManifestIdentity({
    raw: manifestRaw,
    publicKeyPem: input.publicKeyPem,
    requestedVersion: channel?.version ?? requestedVersion,
  });
  if ('status' in validated) return ReleaseOriginReadOutcomeSchema.parse(validated);
  if (channel && channel.releaseDigest !== validated.releaseDigest) {
    return { status: 'corrupt-manifest', version: validated.version };
  }
  if (input.expectedSuiteDigest && validated.suiteDigest !== input.expectedSuiteDigest) {
    return {
      status: 'digest-mismatch',
      expectedSuiteDigest: input.expectedSuiteDigest,
      observedSuiteDigest: validated.suiteDigest,
    };
  }
  const now = input.now ?? new Date();
  if (now.getTime() >= Date.parse(validated.expiresAt)) {
    return {
      status: 'expired',
      version: validated.version,
      expiredAt: validated.expiresAt,
    };
  }
  const revocation = await readReleaseOriginRevocation({
    originRoot: input.originRoot,
    manifest: validated,
    publicKeyPem: input.publicKeyPem,
  });
  if (revocation) return ReleaseOriginReadOutcomeSchema.parse(revocation);

  const objectPaths: Record<string, string> = {};
  const objects = [
    validated.suiteManifest,
    ...validated.suiteAssets,
    validated.sourceArchive,
  ];
  for (const object of objects) {
    input.signal?.throwIfAborted();
    const inspected = await inspectOriginObject(input.originRoot, object, {
      signal: input.signal,
    });
    if (inspected.status === 'missing') {
      return {
        status: 'partial-publication',
        version: validated.version,
        object: object.name,
      };
    }
    if (inspected.status === 'size-mismatch') {
      return {
        status: 'corrupt-object-size',
        version: validated.version,
        object: object.name,
        expectedBytes: object.bytes,
        observedBytes: inspected.observedBytes,
      };
    }
    if (inspected.status === 'corrupt') {
      return {
        status: 'corrupt-object',
        version: validated.version,
        object: object.name,
        expectedSha256: object.sha256,
        observedSha256: inspected.observedSha256,
      };
    }
    objectPaths[object.name] = inspected.path;
  }
  const suite = await readSuiteManifest(objectPaths[validated.suiteManifest.name] ?? '');
  if (!releaseOriginSuiteMatches(validated, suite)) {
    return { status: 'corrupt-manifest', version: validated.version };
  }
  return ReleaseOriginReadOutcomeSchema.parse({
    status: 'ok',
    manifest: validated,
    objectPaths,
    channel,
    historyVerifiedFrom: verifiedFrom,
  });
}
