#!/usr/bin/env bun

import path from 'node:path';
import {
  canonicalDigest,
  readReleaseOrigin,
  readReleaseOriginPrivateKeySecure,
  releaseOriginKeyId,
  releaseOriginPublicKey,
  updateReleaseOriginChannel,
} from 'stitchdevkit';
import {
  publishAndVerifyRollbackReceipt,
  RollbackReceiptContentSchema,
  RollbackRequestSchema,
  readRootOwnedRollbackJson,
  readRootOwnedRollbackText,
} from './release-rollback-contract.ts';
import { ReleaseOwnerProfileSchema } from './release-transaction/contract.ts';

if (Bun.argv.length !== 2) {
  throw new Error('Usage: bun run release:rollback');
}
const profile = ReleaseOwnerProfileSchema.parse(
  await readRootOwnedRollbackJson('/etc/stitchdevkit/release-owner.json'),
);
const request = RollbackRequestSchema.parse(
  await readRootOwnedRollbackJson('/etc/stitchdevkit/release-rollback.json'),
);
const publicKeyPem = await readRootOwnedRollbackText(profile.publicKeyPath, 16_384);
const privateKeyPem = await readReleaseOriginPrivateKeySecure({
  file: profile.privateKeyPath,
  expectedUid: 0,
});
if (
  releaseOriginKeyId(releaseOriginPublicKey(privateKeyPem)) !==
  releaseOriginKeyId(publicKeyPem)
) {
  throw new Error('Rollback signer does not match the configured trust root');
}
const [current, target] = await Promise.all([
  readReleaseOrigin({ originRoot: profile.originRoot, publicKeyPem }),
  readReleaseOrigin({
    originRoot: profile.originRoot,
    publicKeyPem,
    version: request.targetVersion,
  }),
]);
if (current.status !== 'ok' || !current.channel) {
  throw new Error('Current stable channel is not independently verifiable');
}
if (
  target.status !== 'ok' ||
  target.manifest.releaseDigest !== request.targetReleaseDigest
) {
  throw new Error('Rollback target is not the exact retained signed release');
}
const content = RollbackReceiptContentSchema.parse({
  schemaVersion: 1,
  operation: 'rollback',
  channel: profile.channel,
  fromVersion: request.fromVersion,
  fromReleaseDigest: request.fromReleaseDigest,
  targetVersion: target.manifest.version,
  targetReleaseDigest: target.manifest.releaseDigest,
  reason: request.reason,
  requestedAt: request.requestedAt,
});
const receiptDigest = canonicalDigest(content);
const rollbackRoot = path.join(profile.stateRoot, 'rollbacks', profile.channel);
if (current.manifest.releaseDigest === target.manifest.releaseDigest) {
  if (
    current.channel.action !== 'rollback' ||
    current.channel.receiptDigest !== receiptDigest ||
    current.channel.reason !== request.reason
  ) {
    throw new Error('Stable already selects the target through another operation');
  }
  const existing = await publishAndVerifyRollbackReceipt({
    content,
    receiptDigest,
    channelRevision: current.channel.revision,
    channelStatementDigest: current.channel.statementDigest,
    verifiedAt: request.verificationAt,
    privateKeyPem,
    publicKeyPem,
    rollbackRoot,
  });
  console.log(JSON.stringify({ status: 'rollback-verified', receipt: existing }));
  process.exit(0);
}
if (
  current.manifest.version !== request.fromVersion ||
  current.manifest.releaseDigest !== request.fromReleaseDigest
) {
  throw new Error('Stable changed after the sealed rollback request');
}
const updated = await updateReleaseOriginChannel({
  originRoot: profile.originRoot,
  publicKeyPem,
  privateKeyPem,
  channel: profile.channel,
  version: target.manifest.version,
  releaseDigest: target.manifest.releaseDigest,
  receiptDigest,
  action: 'rollback',
  reason: request.reason,
  changedAt: request.requestedAt,
  producerId: profile.producerId,
  expectedCurrent: {
    revision: current.channel.revision,
    statementDigest: current.channel.statementDigest,
  },
});
if (updated.status === 'fenced') {
  console.log(JSON.stringify({ status: 'fenced', channel: profile.channel }));
  process.exit(3);
}
const verified = await readReleaseOrigin({
  originRoot: profile.originRoot,
  publicKeyPem,
});
if (
  verified.status !== 'ok' ||
  verified.channel?.statementDigest !== updated.statement.statementDigest ||
  verified.channel.receiptDigest !== receiptDigest ||
  verified.manifest.releaseDigest !== target.manifest.releaseDigest
) {
  throw new Error('Rollback channel failed independent verification');
}
const receipt = await publishAndVerifyRollbackReceipt({
  content,
  receiptDigest,
  channelRevision: updated.statement.revision,
  channelStatementDigest: updated.statement.statementDigest,
  verifiedAt: request.verificationAt,
  privateKeyPem,
  publicKeyPem,
  rollbackRoot,
});
console.log(JSON.stringify({ status: 'rollback-verified', receipt }));
