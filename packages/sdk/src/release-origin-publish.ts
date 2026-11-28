import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from './canonical-json.ts';
import { durableFiles } from './durable-file.ts';
import { writeFileExactMode } from './exact-mode-file.ts';
import { isMissing } from './fs-presence.ts';
import { withOriginChannelAdmission } from './release-origin-admission.ts';
import {
  type ReleaseOriginManifest,
  ReleaseOriginManifestContentSchema,
  ReleaseOriginManifestSchema,
  type ReleaseOriginObject,
  type ReleaseOriginRevocation,
  ReleaseOriginRevocationContentSchema,
  ReleaseOriginRevocationSchema,
} from './release-origin-contract.ts';
import {
  releaseOriginKeyId,
  releaseOriginPublicKey,
  signReleaseOriginValue,
  verifyReleaseOriginValue,
} from './release-origin-identity.ts';
import { readReleaseOrigin } from './release-origin-read.ts';
import {
  inspectOriginObject,
  originReleaseManifestPath,
  originRevocationPath,
  originStableManifestPath,
  originStagedManifestPath,
} from './release-origin-storage.ts';
import {
  publishImmutableManifest,
  storeOriginObject,
} from './release-origin-storage-write.ts';
import { releaseOriginSuiteMatches } from './release-origin-suite.ts';
import { compareSemanticVersions } from './semantic-version.ts';
import {
  assertCurrentDevKitSuite,
  readSuiteManifest,
  verifyDevKitSuite,
} from './suite.ts';

function signedManifest(
  content: ReturnType<typeof ReleaseOriginManifestContentSchema.parse>,
  privateKeyPem: string,
): ReleaseOriginManifest {
  const releaseDigest = canonicalDigest(content);
  const signed = { ...content, releaseDigest };
  return ReleaseOriginManifestSchema.parse({
    ...signed,
    signature: signReleaseOriginValue(signed, privateKeyPem),
  });
}

function assertManifestSignature(
  manifest: ReleaseOriginManifest,
  publicKeyPem: string,
): void {
  const content = ReleaseOriginManifestContentSchema.parse(manifest);
  const signed = { ...content, releaseDigest: manifest.releaseDigest };
  if (
    canonicalDigest(content) !== manifest.releaseDigest ||
    manifest.producer.keyId !== releaseOriginKeyId(publicKeyPem) ||
    !verifyReleaseOriginValue(signed, manifest.signature, publicKeyPem)
  ) {
    throw new Error('Origin manifest identity verification failed');
  }
}

export async function publishReleaseOriginVersion(input: {
  originRoot: string;
  stagedManifestPath: string;
  publicKeyPem: string;
}): Promise<ReleaseOriginManifest> {
  const manifest = ReleaseOriginManifestSchema.parse(
    JSON.parse(await readFile(input.stagedManifestPath, 'utf8')),
  );
  if (
    path.resolve(input.stagedManifestPath) !==
    originStagedManifestPath(input.originRoot, manifest.releaseDigest)
  ) {
    throw new Error('Staged origin manifest path disagrees with its release digest');
  }
  assertManifestSignature(manifest, input.publicKeyPem);
  for (const object of [
    manifest.suiteManifest,
    ...manifest.suiteAssets,
    manifest.sourceArchive,
  ]) {
    const inspected = await inspectOriginObject(input.originRoot, object);
    if (inspected.status !== 'ok') {
      throw new Error(`Staged origin object is ${inspected.status}: ${object.name}`);
    }
  }
  const suiteObject = await inspectOriginObject(input.originRoot, manifest.suiteManifest);
  if (suiteObject.status !== 'ok') {
    throw new Error('Staged suite manifest object is unavailable');
  }
  const suite = await readSuiteManifest(suiteObject.path);
  if (!releaseOriginSuiteMatches(manifest, suite)) {
    throw new Error('Staged suite disagrees with origin manifest');
  }
  await publishImmutableManifest(
    input.stagedManifestPath,
    originReleaseManifestPath(input.originRoot, manifest.version),
  );
  return manifest;
}

export async function stageReleaseOrigin(input: {
  originRoot: string;
  suiteManifestPath: string;
  sourceArchivePath: string;
  privateKeyPem: string;
  producerId: string;
  publishedAt?: string;
  expiresAt: string;
  retentionUntil: string;
}): Promise<{ manifest: ReleaseOriginManifest; stagedManifestPath: string }> {
  const suiteVerification = await verifyDevKitSuite(input.suiteManifestPath);
  const suite = await readSuiteManifest(input.suiteManifestPath);
  assertCurrentDevKitSuite(suite);
  const publicKeyPem = releaseOriginPublicKey(input.privateKeyPem);
  const suiteRoot = path.dirname(path.resolve(input.suiteManifestPath));
  const suiteManifest = await storeOriginObject(
    input.originRoot,
    input.suiteManifestPath,
    path.basename(input.suiteManifestPath),
  );
  const suiteAssets: ReleaseOriginObject[] = [];
  for (const entry of suite.packages) {
    for (const name of [entry.archive, entry.manifest]) {
      suiteAssets.push(
        await storeOriginObject(input.originRoot, path.join(suiteRoot, name), name),
      );
    }
  }
  const sourceArchive = {
    ...(await storeOriginObject(
      input.originRoot,
      input.sourceArchivePath,
      path.basename(input.sourceArchivePath),
    )),
    format: 'git-archive-tar.gz',
  };
  const existingPath = originReleaseManifestPath(
    input.originRoot,
    suiteVerification.version,
  );
  const existing = await readFile(existingPath, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (existing !== null) {
    const outcome = await readReleaseOrigin({
      originRoot: input.originRoot,
      publicKeyPem,
      version: suiteVerification.version,
      expectedSuiteDigest: suiteVerification.suiteDigest,
    });
    if (
      outcome.status !== 'ok' ||
      outcome.manifest.sourceArchive.sha256 !== sourceArchive.sha256
    ) {
      throw new Error(
        `Origin version ${suiteVerification.version} is already published with different or invalid bytes`,
      );
    }
    const stagedManifestPath = originStagedManifestPath(
      input.originRoot,
      outcome.manifest.releaseDigest,
    );
    await durableFiles.replace(existing, stagedManifestPath);
    return { manifest: outcome.manifest, stagedManifestPath };
  }
  const content = ReleaseOriginManifestContentSchema.parse({
    schemaVersion: 1,
    version: suiteVerification.version,
    sourceSha: suiteVerification.sourceSha,
    suiteDigest: suiteVerification.suiteDigest,
    publishedAt: input.publishedAt ?? new Date().toISOString(),
    expiresAt: input.expiresAt,
    retentionUntil: input.retentionUntil,
    producer: {
      id: input.producerId,
      algorithm: 'ed25519',
      keyId: releaseOriginKeyId(publicKeyPem),
    },
    suiteManifest,
    suiteAssets: suiteAssets.sort((left, right) => left.name.localeCompare(right.name)),
    sourceArchive,
  });
  const manifest = signedManifest(content, input.privateKeyPem);
  const stagedManifestPath = originStagedManifestPath(
    input.originRoot,
    manifest.releaseDigest,
  );
  await durableFiles.replace(
    `${JSON.stringify(manifest, null, 2)}\n`,
    stagedManifestPath,
  );
  return { manifest, stagedManifestPath };
}

export async function promoteReleaseOrigin(input: {
  originRoot: string;
  stagedManifestPath: string;
  publicKeyPem: string;
}): Promise<ReleaseOriginManifest> {
  return withOriginChannelAdmission(
    { originRoot: input.originRoot, channel: 'stable' },
    () => promoteUnderAdmission(input),
  );
}

async function promoteUnderAdmission(input: {
  originRoot: string;
  stagedManifestPath: string;
  publicKeyPem: string;
}): Promise<ReleaseOriginManifest> {
  const manifest = await publishReleaseOriginVersion(input);
  const stableRaw = await readFile(
    originStableManifestPath(input.originRoot),
    'utf8',
  ).catch((error: unknown) => {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  });
  const stable = stableRaw
    ? ReleaseOriginManifestSchema.parse(JSON.parse(stableRaw))
    : null;
  if (stable) assertManifestSignature(stable, input.publicKeyPem);
  const stableVersion = stable?.version ?? null;
  if (stableVersion && compareSemanticVersions(manifest.version, stableVersion) < 0) {
    throw new Error(
      `Origin promotion cannot move stable backward: ${stableVersion} -> ${manifest.version}`,
    );
  }
  await durableFiles.replace(
    `${JSON.stringify(manifest, null, 2)}\n`,
    originStableManifestPath(input.originRoot),
  );
  return manifest;
}

export async function revokeReleaseOrigin(input: {
  originRoot: string;
  version: string;
  releaseDigest: string;
  reason: string;
  privateKeyPem: string;
  producerId: string;
  revokedAt?: string;
}): Promise<ReleaseOriginRevocation> {
  return withOriginChannelAdmission(
    { originRoot: input.originRoot, channel: 'stable' },
    () => revokeUnderAdmission(input),
  );
}

async function revokeUnderAdmission(input: {
  originRoot: string;
  version: string;
  releaseDigest: string;
  reason: string;
  privateKeyPem: string;
  producerId: string;
  revokedAt?: string;
}): Promise<ReleaseOriginRevocation> {
  const publicKeyPem = releaseOriginPublicKey(input.privateKeyPem);
  const release = await readReleaseOrigin({
    originRoot: input.originRoot,
    publicKeyPem,
    version: input.version,
  });
  if (release.status !== 'ok' || release.manifest.releaseDigest !== input.releaseDigest) {
    throw new Error('Revocation must name an existing verified release digest');
  }
  const content = ReleaseOriginRevocationContentSchema.parse({
    schemaVersion: 1,
    version: input.version,
    releaseDigest: input.releaseDigest,
    revokedAt: input.revokedAt ?? new Date().toISOString(),
    reason: input.reason,
    producer: {
      id: input.producerId,
      algorithm: 'ed25519',
      keyId: releaseOriginKeyId(publicKeyPem),
    },
  });
  const revocation = ReleaseOriginRevocationSchema.parse({
    ...content,
    signature: signReleaseOriginValue(content, input.privateKeyPem),
  });
  const target = originRevocationPath(input.originRoot, input.version);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.next`;
  try {
    await writeFileExactMode(temporary, `${JSON.stringify(revocation, null, 2)}\n`, {
      mode: 0o640,
      flag: 'wx',
    });
    await publishImmutableManifest(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return revocation;
}
