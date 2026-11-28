#!/usr/bin/env bun
import { copyFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import {
  type NodeOwnerSourceApproval,
  NodeOwnerSourceApprovalSchema,
} from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import { readBoundedRegularFile } from '../packages/sdk/src/bounded-file.ts';
import { packageArchiveName } from '../packages/sdk/src/package-artifact.ts';
import { DEVKIT_PACKAGE_NAME } from '../packages/sdk/src/package-identity.ts';
import { releaseOriginKeyId } from '../packages/sdk/src/release-origin-identity.ts';
import { readReleaseOrigin } from '../packages/sdk/src/release-origin-read.ts';
import { originObjectPath } from '../packages/sdk/src/release-origin-storage.ts';
import type { ReleaseOwnerProfile } from './release-transaction/contract.ts';
import { readOwnerProfile } from './release-transaction/owner-profile.ts';

/**
 * The release owner freezes what the replicas may install, once, before anything is carried.
 *
 * A replica installs the owner source only against an approval that names its exact bytes, and
 * the carrier never issues that approval itself. The owner does, here: from the signed origin it
 * has just published, read with its own trust key, and only when that release is the sealed
 * version of the sealed candidate. The approval and the installer it names are written beside
 * the transaction's record, where the replication stage reads them and nowhere else.
 */
export function frozenOwnerSourcePaths(
  profile: Pick<ReleaseOwnerProfile, 'stateRoot' | 'version'>,
) {
  const root = path.join(profile.stateRoot, profile.version);
  return {
    approval: path.join(root, 'owner-approval.json'),
    installer: path.join(root, 'owner-installer.tgz'),
  };
}

export async function freezeOwnerSourceApproval(
  profile: Pick<
    ReleaseOwnerProfile,
    'originRoot' | 'publicKeyPath' | 'stateRoot' | 'version' | 'candidateSha'
  >,
): Promise<NodeOwnerSourceApproval> {
  const publicKeyPem = await readBoundedRegularFile(profile.publicKeyPath, 16_384);
  const head = await readReleaseOrigin({ originRoot: profile.originRoot, publicKeyPem });
  if (head.status !== 'ok' || head.channel === null)
    throw new Error(`owner-approval-origin-unreadable: ${head.status}`);
  if (head.manifest.version !== profile.version)
    throw new Error(
      `owner-approval-not-the-sealed-release: the channel serves ${head.manifest.version}, the sealed release is ${profile.version}`,
    );
  if (head.manifest.sourceSha !== profile.candidateSha)
    throw new Error(
      `owner-approval-not-the-sealed-candidate: the release was built from ${head.manifest.sourceSha}, the sealed candidate is ${profile.candidateSha}`,
    );
  const installer = head.manifest.suiteAssets.find(
    (object) => object.name === packageArchiveName(DEVKIT_PACKAGE_NAME, profile.version),
  );
  if (!installer) throw new Error('owner-approval-installer-missing');
  const approval = NodeOwnerSourceApprovalSchema.parse({
    schema: 'node-owner-source-approval/v1',
    version: head.manifest.version,
    sourceSha: head.manifest.sourceSha,
    installerSha256: installer.sha256,
    suiteDigest: head.manifest.suiteDigest,
    releaseDigest: head.manifest.releaseDigest,
    sourceArchiveSha256: head.manifest.sourceArchive.sha256,
    channelStatementDigest: head.channel.statementDigest,
    keyId: releaseOriginKeyId(publicKeyPem),
  });
  const frozen = frozenOwnerSourcePaths(profile);
  const staged = `${frozen.installer}.${process.pid}.tmp`;
  await copyFile(originObjectPath(profile.originRoot, installer.sha256), staged);
  await rename(staged, frozen.installer);
  await writeFileExactMode(frozen.approval, `${JSON.stringify(approval, null, 2)}\n`, {
    mode: 0o600,
  });
  return approval;
}

if (import.meta.main) {
  const approval = await freezeOwnerSourceApproval(await readOwnerProfile());
  console.log(JSON.stringify(approval, null, 2));
}
