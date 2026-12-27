import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { isMissing, lstatOrNull, readdirOrEmpty } from '../../../src/fs-presence.ts';
import { isSha256Hex } from '../../../src/wire-primitives.ts';
import {
  inBoundedBatches,
  linkManifest,
  manifestFile,
  storeLayout,
  writeManifest,
} from './dependency-content-layout.ts';
import {
  type DependencyContentEntrySchema,
  type DependencyContentManifest,
  DependencyContentManifestSchema,
  type DependencyDirectoryEntrySchema,
  type DependencySymlinkEntrySchema,
  RelativePathSchema,
} from './dependency-content-manifest.ts';
import {
  refreshedObjectFingerprints,
  reuseIdentity,
  tryReuseDependencyContent,
} from './dependency-content-reuse.ts';
import {
  type ObjectFingerprint,
  objectFingerprint,
  provenObjects,
  sameFingerprint,
} from './dependency-object-proof.ts';
import { dependencyTopology } from './dependency-topology.ts';

async function publishObject(input: {
  source: string;
  target: string;
  contentSha256: string;
  mode: number;
  bytes: number;
  /* The object as it was when an earlier release last hashed it, if one did. */
  proven: ObjectFingerprint | undefined;
}): Promise<'created' | 'reused'> {
  await mkdirExactMode(path.dirname(input.target), { mode: 0o750, recursive: true });
  const existing = await lstat(input.target).catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (existing) {
    const corrupt = (reason: string): never => {
      throw new Error(`dependency-content-object-corrupt: ${input.target}: ${reason}`);
    };
    if (!existing.isFile()) corrupt('not a regular file');
    if (existing.size !== input.bytes)
      corrupt(`${existing.size} bytes, recorded ${input.bytes}`);
    const mode = existing.mode & 0o7777;
    if (mode !== input.mode) {
      /*
       * The object is hard-linked into release trees, and an install there that marks a package
       * bin executable changes the mode of the shared inode. The object id names the recorded
       * mode, so with its bytes proven unchanged the mode is put back rather than refused.
       */
      if ((await fileSha256(input.target, { sharedInode: true })) !== input.contentSha256)
        corrupt(`mode ${mode.toString(8)} and content differ from the record`);
      await chmod(input.target, input.mode);
      return 'reused';
    }
    if (
      !sameFingerprint(await objectFingerprint(input.target), input.proven) &&
      (await fileSha256(input.target, { sharedInode: true })) !== input.contentSha256
    )
      corrupt('content differs from the record');
    return 'reused';
  }
  const temporary = `${input.target}.${process.pid}.${randomUUID()}.next`;
  await link(input.source, temporary).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EXDEV') {
      throw new Error('dependency-content-store-cross-device');
    }
    throw error;
  });
  try {
    await rename(temporary, input.target);
  } catch (error) {
    await rm(temporary, { force: true });
    const raced = await lstatOrNull(input.target);
    if (!raced) throw error;
    if (
      !raced.isFile() ||
      raced.size !== input.bytes ||
      (raced.mode & 0o7777) !== input.mode ||
      (await fileSha256(input.target, { sharedInode: true })) !== input.contentSha256
    ) {
      throw new Error('dependency-content-object-race-corrupt');
    }
    return 'reused';
  }
  return 'created';
}

/**
 * Deduplicate only already-declared frozen preparation outputs.
 *
 * No path comes from a remote caller: `roots` is the project's existing
 * prepare-cache declaration. A symlink or special inode fails closed. Objects
 * and release files are hardlinks, so the filesystem link count is the durable
 * refcount used by GC and rollback requires no reconstruction step.
 */
export async function materializeDependencyContent(input: {
  releaseRoot: string;
  stateRoot: string;
  releaseSha: string;
  roots: readonly string[];
  reuse?: { prepareCacheKey: string; runnerSha256: string };
}): Promise<DependencyContentManifest> {
  const releaseRoot = path.resolve(input.releaseRoot);
  const roots = [
    ...new Set(input.roots.map((value) => RelativePathSchema.parse(value))),
  ].sort();
  const layout = storeLayout(input.stateRoot);
  const identity = input.reuse ? reuseIdentity({ ...input.reuse, roots }) : null;
  let reuseDecision: DependencyContentManifest['reuseDecision'] = identity
    ? 'evidence-missing'
    : 'not-requested';
  let reuseRefusal: DependencyContentManifest['reuseRefusal'] = null;
  if (identity) {
    const reused = await tryReuseDependencyContent({
      releaseRoot,
      releaseSha: input.releaseSha,
      layout,
      roots,
      identity,
    });
    if (reused.manifest) return reused.manifest;
    reuseDecision = reused.refusal.code;
    reuseRefusal = reused.refusal;
  }
  const proofStartedAt = Date.now();
  const entries: Array<z.infer<typeof DependencyContentEntrySchema>> = [];
  const directories: Array<z.infer<typeof DependencyDirectoryEntrySchema>> = [];
  const symlinks: Array<z.infer<typeof DependencySymlinkEntrySchema>> = [];
  let objectsCreated = 0;
  let objectsReused = 0;
  let logicalBytes = 0;
  const sharedObjects = new Map<string, number>();
  const seenPaths = new Set<string>();
  const seenDirectories = new Set<string>();
  const seenSymlinks = new Set<string>();
  const files: string[] = [];
  const topologyStartedAt = Date.now();
  for (const root of roots) {
    const inventory = await dependencyTopology(releaseRoot, root);
    for (const directory of inventory.directories) {
      if (seenDirectories.has(directory.path)) continue;
      seenDirectories.add(directory.path);
      directories.push(directory);
    }
    for (const entry of inventory.symlinks) {
      if (seenSymlinks.has(entry.path)) continue;
      seenSymlinks.add(entry.path);
      symlinks.push(entry);
    }
    for (const relative of inventory.files) {
      if (seenPaths.has(relative)) continue;
      seenPaths.add(relative);
      files.push(relative);
    }
  }
  const topologyDurationMs = Date.now() - topologyStartedAt;
  const proven = await provenObjects({ refs: layout.refs, excludeSha: input.releaseSha });
  const hashingStartedAt = Date.now();
  const hashed = await inBoundedBatches(files, async (relative) => {
    const source = path.join(releaseRoot, relative);
    const metadata = await lstat(source);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error(`dependency-content-file-changed-during-proof: ${relative}`);
    }
    return {
      relative,
      source,
      mode: metadata.mode & 0o7777,
      bytes: metadata.size,
      contentSha256: await fileSha256(source, { sharedInode: true }),
    };
  });
  const hashingDurationMs = Date.now() - hashingStartedAt;
  const publicationStartedAt = Date.now();
  const published = await inBoundedBatches(hashed, async (file) => {
    const { relative, source, mode, contentSha256 } = file;
    const objectId = canonicalDigest({ contentSha256, mode });
    const object = path.join(layout.objects, objectId.slice(0, 2), objectId);
    const publication = await publishObject({
      source,
      target: object,
      contentSha256,
      mode,
      bytes: file.bytes,
      proven: proven.get(objectId),
    });
    if (publication === 'reused') {
      const temporary = `${source}.${process.pid}.${randomUUID()}.next`;
      await link(object, temporary);
      await rename(temporary, source).catch(async (error: unknown) => {
        await rm(temporary, { force: true });
        throw error;
      });
    }
    return {
      publication,
      objectId,
      bytes: file.bytes,
      entry: {
        path: relative,
        objectId,
        contentSha256,
        mode,
        bytes: file.bytes,
        objectFingerprint: null,
      },
    };
  });
  for (const result of published) {
    if (result.publication === 'created') objectsCreated += 1;
    else objectsReused += 1;
    logicalBytes += result.bytes;
    sharedObjects.set(result.objectId, result.bytes);
    entries.push(result.entry);
  }
  const finalEntries = await refreshedObjectFingerprints(layout, entries);
  finalEntries.sort((left, right) => left.path.localeCompare(right.path));
  const publicationDurationMs = Date.now() - publicationStartedAt;
  entries.sort((left, right) => left.path.localeCompare(right.path));
  const manifestPublicationStartedAt = Date.now();
  const operations: DependencyContentManifest['operations'] = [
    { id: 'topology-walk', durationMs: topologyDurationMs },
    { id: 'content-hashing', durationMs: hashingDurationMs },
    { id: 'object-publication', durationMs: publicationDurationMs },
    { id: 'manifest-publication', durationMs: 0 },
  ];
  const manifest = DependencyContentManifestSchema.parse({
    schema: 'dependency-content-manifest/v1',
    releaseSha: input.releaseSha,
    roots,
    entries: finalEntries,
    directories: directories.sort((left, right) => left.path.localeCompare(right.path)),
    symlinks: symlinks.sort((left, right) => left.path.localeCompare(right.path)),
    reuseIdentity: identity,
    proof: 'measured',
    reuseDecision,
    reuseRefusal,
    proofDurationMs: Date.now() - proofStartedAt,
    operations,
    logicalBytes,
    exclusiveBytes: 0,
    sharedBytes: [...sharedObjects.values()].reduce((total, value) => total + value, 0),
    objectsCreated,
    objectsReused,
  });
  await writeManifest(manifestFile(layout.refs, input.releaseSha), manifest);
  operations[3] = {
    id: 'manifest-publication',
    durationMs: Date.now() - manifestPublicationStartedAt,
  };
  const measuredManifest = DependencyContentManifestSchema.parse({
    ...manifest,
    proofDurationMs: Date.now() - proofStartedAt,
    operations,
  });
  const ref = manifestFile(layout.refs, input.releaseSha);
  await writeManifest(ref, measuredManifest);
  /*
   * The reuse index is the same inode, not a second copy of it. Two full writes of
   * one object cost 148 MB apiece at one consumer, and the link costs nothing while
   * saying the truth: these are the same bytes, wanted by two readers.
   */
  if (identity)
    await linkManifest(ref, manifestFile(layout.evidence, canonicalDigest(identity)));
  return measuredManifest;
}

/**
 * What a manifest costs when nothing collects it.
 *
 * `refs` was pruned by the existence of the release it names and stayed small;
 * `evidence` was never walked at all, so no manifest written under a reuse identity
 * had ever been removed. Measured on a production node in September: 18 refs
 * holding 1.8 GB against 61 evidence manifests holding 7.3 GB, the oldest of them
 * three weeks older than any release still on the machine — 22 manifests for four
 * releases of one application.
 *
 * The rule is the one this store already uses for objects: the link count is the
 * refcount. A manifest whose bytes no live ref shares is wanted by nobody, so it
 * goes; one written by a version that stored two independent copies has a link
 * count of one either way and is collected on the first pass, which costs that
 * application one re-measure and returns the gigabytes it was holding.
 */
export async function collectDependencyContent(input: {
  stateRoot: string;
  releasesRoot: string;
}): Promise<{
  removedObjects: number;
  removedRefs: number;
  removedEvidence: number;
  retainedObjects: number;
}> {
  const layout = storeLayout(input.stateRoot);
  let removedRefs = 0;
  for (const name of await readdirOrEmpty(layout.refs)) {
    const sha = /^([0-9a-f]{40})\.json\.gz$/u.exec(name)?.[1];
    if (sha === undefined) continue;
    /* Only a release root that is not there releases its reference: an unreadable one keeps it. */
    if (await lstatOrNull(path.join(input.releasesRoot, sha))) continue;
    await rm(path.join(layout.refs, name));
    removedRefs += 1;
  }
  let removedEvidence = 0;
  for (const name of await readdirOrEmpty(layout.evidence)) {
    if (!/^[0-9a-f]{64}\.json\.gz$/u.test(name)) continue;
    const target = path.join(layout.evidence, name);
    const metadata = await stat(target);
    if (!metadata.isFile()) throw new Error('dependency-content-evidence-not-regular');
    if (metadata.nlink > 1) continue;
    await rm(target);
    removedEvidence += 1;
  }
  let removedObjects = 0;
  let retainedObjects = 0;
  for (const prefix of await readdirOrEmpty(layout.objects)) {
    if (!/^[0-9a-f]{2}$/u.test(prefix)) continue;
    const directory = path.join(layout.objects, prefix);
    for (const name of await readdir(directory)) {
      if (!isSha256Hex(name)) continue;
      const target = path.join(directory, name);
      const metadata = await stat(target);
      if (!metadata.isFile()) throw new Error('dependency-content-object-not-regular');
      if (metadata.nlink === 1) {
        await rm(target);
        removedObjects += 1;
      } else retainedObjects += 1;
    }
  }
  return { removedObjects, removedRefs, removedEvidence, retainedObjects };
}
