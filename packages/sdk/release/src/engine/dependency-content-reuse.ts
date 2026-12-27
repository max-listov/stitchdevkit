import { randomUUID } from 'node:crypto';
import { link, lstat, readdir, readlink, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
import {
  inBoundedBatches,
  linkManifest,
  manifestFile,
  readManifest,
  type storeLayout,
  writeManifest,
} from './dependency-content-layout.ts';
import {
  type DependencyContentManifest,
  DependencyContentManifestSchema,
  DependencyContentReuseIdentitySchema,
} from './dependency-content-manifest.ts';
import { objectFingerprint, sameFingerprint } from './dependency-object-proof.ts';

export function reuseIdentity(input: {
  prepareCacheKey: string;
  runnerSha256: string;
  roots: readonly string[];
}) {
  return DependencyContentReuseIdentitySchema.parse({
    prepareCacheKey: input.prepareCacheKey,
    runnerSha256: input.runnerSha256,
    rootsDigest: canonicalDigest([...input.roots].sort()),
    policyDigest: canonicalDigest({
      schema: 'dependency-content-reuse-policy/v1',
      platform: `${process.platform}/${process.arch}`,
      bun: Bun.version,
    }),
  });
}

/** The reason a proof check reports when the path could not be inspected at all: the comparison was never made. */
function unreadableProof(cause: unknown): string {
  return `could not be inspected to compare with the durable proof (${cause instanceof Error ? cause.message : String(cause)})`;
}

export async function refreshedObjectFingerprints(
  layout: ReturnType<typeof storeLayout>,
  entries: DependencyContentManifest['entries'],
): Promise<DependencyContentManifest['entries']> {
  const fingerprints = new Map<string, Awaited<ReturnType<typeof objectFingerprint>>>();
  const objectIds = [...new Set(entries.map((entry) => entry.objectId))];
  const observed = await inBoundedBatches(objectIds, async (objectId) => ({
    objectId,
    fingerprint: await objectFingerprint(
      path.join(layout.objects, objectId.slice(0, 2), objectId),
    ),
  }));
  for (const entry of observed) {
    fingerprints.set(entry.objectId, entry.fingerprint);
  }
  return entries.map((entry) => ({
    ...entry,
    objectFingerprint: fingerprints.get(entry.objectId) ?? null,
  }));
}

export async function tryReuseDependencyContent(input: {
  releaseRoot: string;
  releaseSha: string;
  layout: ReturnType<typeof storeLayout>;
  roots: readonly string[];
  identity: z.infer<typeof DependencyContentReuseIdentitySchema>;
}): Promise<
  | { manifest: DependencyContentManifest; refusal: null }
  | {
      manifest: null;
      refusal: NonNullable<DependencyContentManifest['reuseRefusal']>;
    }
> {
  const evidenceName = canonicalDigest(input.identity);
  const evidencePath = manifestFile(input.layout.evidence, evidenceName);
  const raw = await readManifest(input.layout.evidence, evidenceName);
  if (raw === null) {
    return {
      manifest: null,
      refusal: {
        code: 'evidence-missing',
        path: null,
        reason: 'no durable proof exists for this exact reuse identity',
      },
    };
  }
  const prior = DependencyContentManifestSchema.safeParse(JSON.parse(raw));
  if (
    !prior.success ||
    !prior.data.reuseIdentity ||
    canonicalJson(prior.data.reuseIdentity) !== canonicalJson(input.identity) ||
    canonicalJson(prior.data.roots) !== canonicalJson([...input.roots]) ||
    prior.data.directories.length === 0 ||
    prior.data.entries.some((entry) => entry.objectFingerprint === null)
  ) {
    return {
      manifest: null,
      refusal: {
        code: 'evidence-invalid',
        path: null,
        reason: 'durable proof is corrupt, incomplete, or belongs to another identity',
      },
    };
  }
  const startedAt = Date.now();
  const replacements: Array<{ source: string; object: string }> = [];
  /*
   * Checked in bounded batches rather than one directory at a time; the first
   * refusal in manifest order is the one named, so the answer does not depend
   * on which check happened to finish first.
   */
  const boundaryRefusals = [
    ...(await inBoundedBatches(prior.data.directories, async (directory) => {
      const target = path.join(input.releaseRoot, directory.path);
      const seen = await presenceOf(() => lstat(target));
      if (seen.status === 'unavailable')
        return { path: directory.path, reason: unreadableProof(seen.cause) };
      const metadata = seen.status === 'ok' ? seen.value : null;
      if (
        !metadata?.isDirectory() ||
        metadata.isSymbolicLink() ||
        (metadata.mode & 0o7777) !== directory.mode
      ) {
        return {
          path: directory.path,
          reason: 'directory type or mode differs from the durable proof',
        };
      }
      const children = await readdir(target);
      children.sort();
      return canonicalJson(children) === canonicalJson(directory.children)
        ? null
        : {
            path: directory.path,
            reason: 'directory children differ from the durable proof',
          };
    })),
    ...(await inBoundedBatches(prior.data.symlinks, async (entry) => {
      const target = path.join(input.releaseRoot, entry.path);
      const seen = await presenceOf(() => lstat(target));
      if (seen.status === 'unavailable')
        return { path: entry.path, reason: unreadableProof(seen.cause) };
      const metadata = seen.status === 'ok' ? seen.value : null;
      return metadata?.isSymbolicLink() && (await readlink(target)) === entry.target
        ? null
        : { path: entry.path, reason: 'symlink target differs from the durable proof' };
    })),
  ];
  const boundaryRefusal = boundaryRefusals.find((refusal) => refusal !== null);
  if (boundaryRefusal) {
    return {
      manifest: null,
      refusal: { code: 'boundary-mismatch', ...boundaryRefusal },
    };
  }
  type Inspection =
    | { status: 'boundary-mismatch'; path: string; reason: string }
    | { status: 'object-mismatch'; path: string; reason: string }
    | { status: 'ok'; source: string; object: string };
  const inspected = await inBoundedBatches(
    prior.data.entries,
    async (entry): Promise<Inspection> => {
      const source = path.join(input.releaseRoot, entry.path);
      const seen = await presenceOf(() => lstat(source));
      if (seen.status === 'unavailable')
        return {
          status: 'boundary-mismatch',
          path: entry.path,
          reason: unreadableProof(seen.cause),
        };
      const metadata = seen.status === 'ok' ? seen.value : null;
      if (
        !metadata?.isFile() ||
        metadata.isSymbolicLink() ||
        metadata.size !== entry.bytes ||
        (metadata.mode & 0o7777) !== entry.mode
      ) {
        return {
          status: 'boundary-mismatch',
          path: entry.path,
          reason: 'file type, size, or mode differs from the durable proof',
        };
      }
      const object = path.join(
        input.layout.objects,
        entry.objectId.slice(0, 2),
        entry.objectId,
      );
      const fingerprint = await presenceOf(() => objectFingerprint(object));
      if (fingerprint.status === 'unavailable')
        return {
          status: 'object-mismatch',
          path: entry.path,
          reason: unreadableProof(fingerprint.cause),
        };
      if (
        !sameFingerprint(
          fingerprint.status === 'ok' ? fingerprint.value : null,
          entry.objectFingerprint,
        )
      ) {
        return {
          status: 'object-mismatch',
          path: entry.path,
          reason: 'content-store object fingerprint differs from the durable proof',
        };
      }
      return { status: 'ok', source, object };
    },
  );
  const boundaryMismatch = inspected.find(
    (entry) => entry.status === 'boundary-mismatch',
  );
  if (boundaryMismatch?.status === 'boundary-mismatch') {
    return {
      manifest: null,
      refusal: {
        code: boundaryMismatch.status,
        path: boundaryMismatch.path,
        reason: boundaryMismatch.reason,
      },
    };
  }
  const objectMismatch = inspected.find((entry) => entry.status === 'object-mismatch');
  if (objectMismatch?.status === 'object-mismatch') {
    return {
      manifest: null,
      refusal: {
        code: objectMismatch.status,
        path: objectMismatch.path,
        reason: objectMismatch.reason,
      },
    };
  }
  for (const entry of inspected) {
    if (entry.status === 'ok')
      replacements.push({ source: entry.source, object: entry.object });
  }
  /*
   * Validation is a read-only pass. A late mismatch must leave the candidate
   * byte-for-byte as prepare produced it so the measured fallback starts from
   * one coherent tree, not a half-reused tree.
   */
  await inBoundedBatches(replacements, async (replacement) => {
    const temporary = `${replacement.source}.${process.pid}.${randomUUID()}.next`;
    await link(replacement.object, temporary);
    await rename(temporary, replacement.source).catch(async (error: unknown) => {
      await rm(temporary, { force: true });
      throw error;
    });
  });
  const manifest = DependencyContentManifestSchema.parse({
    ...prior.data,
    entries: await refreshedObjectFingerprints(input.layout, prior.data.entries),
    releaseSha: input.releaseSha,
    proof: 'reused',
    reuseDecision: 'reused',
    reuseRefusal: null,
    proofDurationMs: Date.now() - startedAt,
    operations: [
      { id: 'topology-walk', durationMs: 0 },
      { id: 'content-hashing', durationMs: 0 },
      { id: 'object-publication', durationMs: Date.now() - startedAt },
      { id: 'manifest-publication', durationMs: 0 },
    ],
    objectsCreated: 0,
    objectsReused: prior.data.entries.length,
  });
  const reusedRef = manifestFile(input.layout.refs, input.releaseSha);
  await writeManifest(reusedRef, manifest);
  await linkManifest(reusedRef, evidencePath);
  return { manifest, refusal: null };
}
