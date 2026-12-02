import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFile } from '../../src/bounded-file.ts';
import { canonicalDigest } from '../../src/canonical-json.ts';
import { durableFiles } from '../../src/durable-file.ts';
import { isMissing } from '../../src/fs-presence.ts';
import { withOriginChannelAdmission } from '../../src/release-origin-admission.ts';
import { verifyReleaseOriginChannelStatement } from '../../src/release-origin-channel-identity.ts';
import {
  type ReleaseOriginChannelStatement,
  ReleaseOriginChannelStatementContentSchema,
  ReleaseOriginChannelStatementSchema,
} from '../../src/release-origin-contract.ts';
import {
  releaseOriginKeyId,
  releaseOriginPublicKey,
  signReleaseOriginValue,
} from '../../src/release-origin-identity.ts';
import { readReleaseOrigin } from '../../src/release-origin-read.ts';
import {
  originChannelLockPath,
  originChannelRevisionPath,
  originStableManifestPath,
} from '../../src/release-origin-storage.ts';
import { publishImmutableManifest } from '../../src/release-origin-storage-write.ts';
import { compareSemanticVersions } from '../../src/semantic-version.ts';
import { withFileFence } from './file-fence.ts';

type ReleaseOriginChannelOutcome =
  | { status: 'ok'; statement: ReleaseOriginChannelStatement }
  | { status: 'fenced'; channel: string };

type ReleaseOriginExpectedChannel = {
  revision: number;
  statementDigest: string;
};

function statementBytes(statement: ReleaseOriginChannelStatement): string {
  return `${JSON.stringify(statement, null, 2)}\n`;
}

export async function updateReleaseOriginChannel(input: {
  originRoot: string;
  publicKeyPem: string;
  privateKeyPem: string;
  channel: string;
  version: string;
  releaseDigest: string;
  receiptDigest: string;
  action: 'promote' | 'rollback';
  reason?: string;
  changedAt: string;
  producerId: string;
  expectedCurrent?: ReleaseOriginExpectedChannel;
}): Promise<ReleaseOriginChannelOutcome> {
  return withOriginChannelAdmission(
    { originRoot: input.originRoot, channel: input.channel },
    () => updateChannelUnderAdmission(input),
  );
}

async function updateChannelUnderAdmission(input: {
  originRoot: string;
  publicKeyPem: string;
  privateKeyPem: string;
  channel: string;
  version: string;
  releaseDigest: string;
  receiptDigest: string;
  action: 'promote' | 'rollback';
  reason?: string;
  changedAt: string;
  producerId: string;
  expectedCurrent?: ReleaseOriginExpectedChannel;
}): Promise<ReleaseOriginChannelOutcome> {
  if (
    releaseOriginKeyId(releaseOriginPublicKey(input.privateKeyPem)) !==
    releaseOriginKeyId(input.publicKeyPem)
  ) {
    throw new Error('Channel signer does not match the configured origin identity');
  }
  const lockFile = originChannelLockPath(input.originRoot, input.channel);
  await mkdir(path.dirname(lockFile), { recursive: true });
  const fenced = await withFileFence({
    lockFile,
    action: async (): Promise<ReleaseOriginChannelOutcome> => {
      const release = await readReleaseOrigin({
        originRoot: input.originRoot,
        publicKeyPem: input.publicKeyPem,
        version: input.version,
      });
      if (
        release.status !== 'ok' ||
        release.manifest.releaseDigest !== input.releaseDigest
      ) {
        throw new Error('Channel target is not an existing verified origin release');
      }
      const currentRaw = await readBoundedRegularFile(
        originStableManifestPath(input.originRoot),
      ).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      const current = currentRaw
        ? verifyReleaseOriginChannelStatement({
            raw: JSON.parse(currentRaw),
            publicKeyPem: input.publicKeyPem,
          })
        : null;
      if (currentRaw && !current) throw new Error('Current channel statement is invalid');
      if (
        input.expectedCurrent &&
        (!current ||
          current.revision !== input.expectedCurrent.revision ||
          current.statementDigest !== input.expectedCurrent.statementDigest)
      ) {
        return { status: 'fenced', channel: input.channel };
      }
      if (
        current &&
        current.version === input.version &&
        current.releaseDigest === input.releaseDigest &&
        current.receiptDigest === input.receiptDigest &&
        current.action === input.action
      ) {
        return { status: 'ok', statement: current };
      }
      if (input.action === 'rollback' && !input.reason) {
        throw new Error('Rollback requires an explicit reason');
      }
      if (
        current &&
        input.action === 'promote' &&
        compareSemanticVersions(input.version, current.version) < 0
      ) {
        throw new Error(
          'Backward channel movement requires an explicit rollback operation',
        );
      }
      const content = ReleaseOriginChannelStatementContentSchema.parse({
        schemaVersion: 1,
        channel: input.channel,
        revision: (current?.revision ?? 0) + 1,
        version: input.version,
        releaseDigest: input.releaseDigest,
        receiptDigest: input.receiptDigest,
        previousStatementDigest: current?.statementDigest ?? null,
        action: input.action,
        reason: input.reason ?? null,
        changedAt: input.changedAt,
        producer: {
          id: input.producerId,
          algorithm: 'ed25519',
          keyId: releaseOriginKeyId(input.publicKeyPem),
        },
      });
      const statementDigest = canonicalDigest(content);
      const signed = { ...content, statementDigest };
      const statement = ReleaseOriginChannelStatementSchema.parse({
        ...signed,
        signature: signReleaseOriginValue(signed, input.privateKeyPem),
      });
      const revisionPath = originChannelRevisionPath(
        input.originRoot,
        input.channel,
        statement.revision,
        statement.statementDigest,
      );
      const staged = `${revisionPath}.${process.pid}.next`;
      await durableFiles.replace(statementBytes(statement), staged);
      try {
        await publishImmutableManifest(staged, revisionPath);
      } finally {
        await rm(staged, { force: true });
      }
      await durableFiles.replace(
        statementBytes(statement),
        originStableManifestPath(input.originRoot),
      );
      return { status: 'ok', statement };
    },
  });
  return fenced.acquired ? fenced.value : { status: 'fenced', channel: input.channel };
}
