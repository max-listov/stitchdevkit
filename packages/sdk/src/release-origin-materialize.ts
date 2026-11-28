import { copyFile, lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { sha256Hex } from './canonical-json.ts';
import {
  type ReleaseOriginEvidence,
  ReleaseOriginEvidenceSchema,
  type ReleaseOriginManifest,
} from './release-origin-contract.ts';
import { type SuiteVerificationResult, verifyDevKitSuite } from './suite.ts';

function requiredObjectPath(
  objectPaths: Readonly<Record<string, string>>,
  name: string,
): string {
  const source = objectPaths[name];
  if (!source) throw new Error(`Verified origin object is unavailable: ${name}`);
  return source;
}

export function releaseOriginEvidence(
  manifest: ReleaseOriginManifest,
): ReleaseOriginEvidence {
  return ReleaseOriginEvidenceSchema.parse({
    kind: 'internal',
    version: manifest.version,
    sourceSha: manifest.sourceSha,
    suiteDigest: manifest.suiteDigest,
    releaseDigest: manifest.releaseDigest,
    sourceArchiveSha256: manifest.sourceArchive.sha256,
    producerKeyId: manifest.producer.keyId,
  });
}

/** Both a fresh publication and a reused cache must carry the exact signed bytes. */
export async function verifyReleaseOriginSuite(input: {
  destination: string;
  manifest: ReleaseOriginManifest;
  signal?: AbortSignal;
}): Promise<SuiteVerificationResult> {
  input.signal?.throwIfAborted();
  const root = path.resolve(input.destination);
  if (!(await lstat(root)).isDirectory()) {
    throw new Error('Signed origin suite must be a direct directory');
  }
  const objects = [input.manifest.suiteManifest, ...input.manifest.suiteAssets];
  const boundary = await createManagedFileBoundary({
    root,
    maxReadBytes: Math.max(...objects.map((object) => object.bytes)),
  });
  const verifiedBytes = new Map<string, Buffer>();
  for (const object of objects) {
    input.signal?.throwIfAborted();
    const read = await boundary.read(object.name, {
      rejectSymlinks: true,
      singleLink: false,
      stable: true,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const bytes = Buffer.from(read.bytes);
    if (bytes.byteLength !== object.bytes || sha256Hex(bytes) !== object.sha256) {
      throw new Error(`Materialized signed origin object disagrees: ${object.name}`);
    }
    verifiedBytes.set(object.name, bytes);
  }
  const verified = await verifyDevKitSuite(
    path.join(root, input.manifest.suiteManifest.name),
    {
      anchoredDirectory: true,
      directoryReader: {
        readDirectory: () => readdir(root),
        async readFile(name, maximumBytes, label) {
          const bytes = verifiedBytes.get(name);
          if (!bytes || bytes.byteLength > maximumBytes) {
            throw new Error(`${label} is not a bounded signed origin object: ${name}`);
          }
          return bytes;
        },
      },
    },
  );
  if (
    verified.version !== input.manifest.version ||
    verified.sourceSha !== input.manifest.sourceSha ||
    verified.suiteDigest !== input.manifest.suiteDigest
  ) {
    throw new Error('Materialized suite disagrees with signed origin manifest');
  }
  return verified;
}

export async function materializeReleaseOriginSuite(input: {
  destination: string;
  manifest: ReleaseOriginManifest;
  objectPaths: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}): Promise<{ manifestPath: string; evidence: ReleaseOriginEvidence }> {
  input.signal?.throwIfAborted();
  const destination = path.resolve(input.destination);
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = await mkdtemp(path.join(path.dirname(destination), '.origin-suite-'));
  try {
    for (const object of [input.manifest.suiteManifest, ...input.manifest.suiteAssets]) {
      input.signal?.throwIfAborted();
      await copyFile(
        requiredObjectPath(input.objectPaths, object.name),
        path.join(temporary, object.name),
      );
    }
    await verifyReleaseOriginSuite({
      destination: temporary,
      manifest: input.manifest,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    input.signal?.throwIfAborted();
    try {
      await rename(temporary, destination);
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error) ||
        (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY')
      ) {
        throw error;
      }
      // A concurrent publisher may have won. Its complete bytes and identity
      // must verify against the same signed origin before either caller uses them.
      await verifyReleaseOriginSuite({
        destination,
        manifest: input.manifest,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }
    return {
      manifestPath: path.join(destination, input.manifest.suiteManifest.name),
      evidence: releaseOriginEvidence(input.manifest),
    };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function materializeReleaseOriginSource(input: {
  destination: string;
  manifest: ReleaseOriginManifest;
  objectPaths: Readonly<Record<string, string>>;
}): Promise<{ sourceArchivePath: string; evidence: ReleaseOriginEvidence }> {
  const destination = path.resolve(input.destination);
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.next`;
  try {
    await copyFile(
      requiredObjectPath(input.objectPaths, input.manifest.sourceArchive.name),
      temporary,
    );
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return {
    sourceArchivePath: destination,
    evidence: releaseOriginEvidence(input.manifest),
  };
}
