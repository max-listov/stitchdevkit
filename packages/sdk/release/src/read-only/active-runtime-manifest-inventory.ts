import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  type ActiveRuntimeManifestSet,
  ReadableActiveRuntimeManifestSetSchema,
  RuntimeManifestLifecycleTransitionSchema,
} from '../contract/active-runtime-manifest.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../contract/runtime-manifest.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { ObservationActivationSetIdentitySchema } from '../process/observation-process-activation.ts';
import {
  activeRuntimeManifestSetPath,
  digestRuntimeManifestSource,
} from '../runtime/manifest-registry.ts';

export const ActiveRuntimeManifestInventoryReadInputSchema = z.strictObject({
  maxBytes: z.number().int().min(1_024).max(8_388_608).default(1_048_576),
});
type ActiveRuntimeManifestInventoryReadInput = z.input<
  typeof ActiveRuntimeManifestInventoryReadInputSchema
>;

const ActiveRuntimeManifestInventoryDeploymentSchema = z.strictObject({
  activatedAt: UtcInstantSchema,
  manifestSha256: Sha256HexSchema,
  activationSet: ObservationActivationSetIdentitySchema.nullable(),
  rollbackReleaseSha: GitShaSchema.nullable(),
  manifest: ProductionRuntimeManifestSchema,
});

export const ActiveRuntimeManifestInventoryReadResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('ok'),
      schema: z.literal('active-runtime-manifest-inventory/v1'),
      revisionSha256: Sha256HexSchema,
      sourceBytes: z.number().int().nonnegative(),
      deployments: z.array(ActiveRuntimeManifestInventoryDeploymentSchema),
      transitions: z.array(RuntimeManifestLifecycleTransitionSchema),
    }),
    z.strictObject({ status: z.literal('corrupt-registry') }),
    z.strictObject({ status: z.literal('registry-changed') }),
    z.strictObject({
      status: z.literal('missing-artifact'),
      releaseSha: GitShaSchema,
    }),
    z.strictObject({
      status: z.literal('invalid-artifact'),
      releaseSha: GitShaSchema,
    }),
    z.strictObject({
      status: z.literal('digest-mismatch'),
      releaseSha: GitShaSchema,
      expectedSha256: Sha256HexSchema,
      actualSha256: Sha256HexSchema,
    }),
    z.strictObject({
      status: z.literal('oversized'),
      maxBytes: z.number().int().positive(),
      observedBytes: z.number().int().nonnegative(),
    }),
  ],
);
export type ActiveRuntimeManifestInventoryReadResult = z.infer<
  typeof ActiveRuntimeManifestInventoryReadResultSchema
>;

type ActiveRuntimeManifestInventoryReader = (
  input?: ActiveRuntimeManifestInventoryReadInput,
) => Promise<ActiveRuntimeManifestInventoryReadResult>;

async function readBoundedFile(
  target: string,
  remainingBytes: number,
): Promise<
  | { status: 'ok'; bytes: string; size: number }
  | { status: 'missing' }
  | { status: 'invalid' }
  | {
      status: 'oversized';
      size: number;
    }
> {
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: unknown) => {
      if (isMissing(error)) {
        return null;
      }
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ELOOP' || error.code === 'ENOTDIR')
      ) {
        return false;
      }
      throw error;
    },
  );
  if (handle === null) return { status: 'missing' };
  if (handle === false) return { status: 'invalid' };
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) return { status: 'invalid' };
    if (fileStat.size > remainingBytes) {
      return { status: 'oversized', size: fileStat.size };
    }
    return { status: 'ok', bytes: await handle.readFile('utf8'), size: fileStat.size };
  } finally {
    await handle.close();
  }
}

type BoundedFileRead = Awaited<ReturnType<typeof readBoundedFile>>;

function sameBoundedFile(left: BoundedFileRead, right: BoundedFileRead): boolean {
  if (left.status !== right.status) return false;
  if (left.status === 'ok' && right.status === 'ok') return left.bytes === right.bytes;
  if (left.status === 'oversized' && right.status === 'oversized') {
    return left.size === right.size;
  }
  return true;
}

async function readInventoryUnlocked(
  runtimeRoot: string,
  rawInput: ActiveRuntimeManifestInventoryReadInput = {},
  registrySnapshot?: BoundedFileRead,
): Promise<ActiveRuntimeManifestInventoryReadResult> {
  const input = ActiveRuntimeManifestInventoryReadInputSchema.parse(rawInput);
  {
    const registryRead =
      registrySnapshot ??
      (await readBoundedFile(activeRuntimeManifestSetPath(runtimeRoot), input.maxBytes));
    if (registryRead.status === 'oversized') {
      return {
        status: 'oversized',
        maxBytes: input.maxBytes,
        observedBytes: registryRead.size,
      };
    }
    if (registryRead.status === 'invalid') return { status: 'corrupt-registry' };
    let sourceBytes = registryRead.status === 'ok' ? registryRead.size : 0;
    let registry: ActiveRuntimeManifestSet;
    try {
      registry =
        registryRead.status === 'missing'
          ? ReadableActiveRuntimeManifestSetSchema.parse({
              schema: 'active-runtime-manifest-set/v1',
              manifests: [],
              transitions: [],
            })
          : ReadableActiveRuntimeManifestSetSchema.parse(JSON.parse(registryRead.bytes));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof z.ZodError) {
        return { status: 'corrupt-registry' };
      }
      throw error;
    }

    const deployments = [];
    for (const entry of registry.manifests) {
      const target = path.join(
        runtimeRoot,
        'releases',
        entry.releaseSha,
        RUNTIME_MANIFEST_RELATIVE_PATH,
      );
      const artifactRead = await readBoundedFile(target, input.maxBytes - sourceBytes);
      if (artifactRead.status === 'missing') {
        return { status: 'missing-artifact', releaseSha: entry.releaseSha };
      }
      if (artifactRead.status === 'invalid') {
        return { status: 'invalid-artifact', releaseSha: entry.releaseSha };
      }
      if (artifactRead.status === 'oversized') {
        return {
          status: 'oversized',
          maxBytes: input.maxBytes,
          observedBytes: sourceBytes + artifactRead.size,
        };
      }
      sourceBytes += artifactRead.size;
      let manifest: ProductionRuntimeManifest;
      try {
        manifest = ProductionRuntimeManifestSchema.parse(JSON.parse(artifactRead.bytes));
      } catch (error) {
        if (error instanceof SyntaxError || error instanceof z.ZodError) {
          return { status: 'invalid-artifact', releaseSha: entry.releaseSha };
        }
        throw error;
      }
      /*
       * The bytes, not the parse of them. This used to digest `manifest`, so a
       * reader whose schema had learned one new default disagreed with every
       * digest recorded before it and refused the registration fail-closed.
       */
      const actualSha256 = digestRuntimeManifestSource(artifactRead.bytes);
      if (actualSha256 !== entry.manifestSha256) {
        return {
          status: 'digest-mismatch',
          releaseSha: entry.releaseSha,
          expectedSha256: entry.manifestSha256,
          actualSha256,
        };
      }
      if (
        manifest.releaseSha !== entry.releaseSha ||
        canonicalJson(manifest.identity) !== canonicalJson(entry.identity)
      ) {
        return { status: 'invalid-artifact', releaseSha: entry.releaseSha };
      }
      deployments.push({
        activatedAt: entry.activatedAt,
        manifestSha256: entry.manifestSha256,
        activationSet: entry.activationSet,
        rollbackReleaseSha: entry.rollbackReleaseSha,
        manifest,
      });
    }
    deployments.sort((left, right) =>
      canonicalJson(left.manifest.identity).localeCompare(
        canonicalJson(right.manifest.identity),
      ),
    );
    const transitions = [...registry.transitions].sort((left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
    );
    const revisionSha256 = canonicalDigest({
      schema: 'active-runtime-manifest-inventory/v1',
      deployments,
      transitions,
    });
    return ActiveRuntimeManifestInventoryReadResultSchema.parse({
      status: 'ok',
      schema: 'active-runtime-manifest-inventory/v1',
      revisionSha256,
      sourceBytes,
      deployments,
      transitions,
    });
  }
}

async function readInventory(
  runtimeRoot: string,
  rawInput: ActiveRuntimeManifestInventoryReadInput = {},
): Promise<ActiveRuntimeManifestInventoryReadResult> {
  const input = ActiveRuntimeManifestInventoryReadInputSchema.parse(rawInput);
  const registry = activeRuntimeManifestSetPath(runtimeRoot);
  /*
   * Atomic publication makes the registry bytes a read lease. Read them once,
   * resolve only immutable release artifacts named by that snapshot, then
   * verify the same bytes are still current. A concurrent writer costs a
   * bounded retry; it never makes a reader take the writer lock or start a
   * lock-holder process.
   */
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await readBoundedFile(registry, input.maxBytes);
    const inventory = await readInventoryUnlocked(runtimeRoot, input, before);
    const after = await readBoundedFile(registry, input.maxBytes);
    if (sameBoundedFile(before, after)) return inventory;
  }
  return { status: 'registry-changed' };
}

/**
 * How many runtime roots keep a remembered inventory at once.
 *
 * One entry per root the process actually reads. A node serves a handful; the
 * bound exists so a long-lived process that walked many roots cannot grow a map
 * nobody ever empties.
 */
const INVENTORY_MEMO_LIMIT = 64;

type InventoryMemo = {
  registry: string;
  artifacts: Array<{ target: string; identity: string }>;
  maxBytes: number;
  result: ActiveRuntimeManifestInventoryReadResult;
};

const inventoryMemos = new Map<string, InventoryMemo>();

/**
 * What the file system says this exact file is, without opening or reading it.
 *
 * Device, inode, size and modification time. Every writer here publishes by
 * atomic rename, so a changed file is a different inode rather than the same
 * inode with new bytes, and a release artifact under its own SHA is immutable by
 * construction. `lstat` rather than `stat`, so a symlink swapped in where a
 * regular file used to be is not mistaken for the file that was remembered.
 */
async function fileIdentity(target: string): Promise<string | null> {
  const entry = await lstatOrNull(target);
  if (entry === null || !entry.isFile()) return null;
  return `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeMs}`;
}

/**
 * Serve an unchanged inventory without reading it again.
 *
 * Measured on a production node: every inventory read opened the registry and
 * each deployment's runtime manifest, parsed both through their schemas,
 * digested every manifest's bytes and then canonicalised the whole set to derive
 * one revision digest — on every request, for every deployment, whether or not
 * anything had moved. The reading service is the one that answers the fleet's
 * questions, and after the failure-event cursor repair it was still spending
 * 6.3% of a core with no work to report; this is where the rest of it went.
 *
 * The memo is keyed by what the inputs *are* rather than by when they were last
 * looked at: the registry's identity plus the identity of every artifact that
 * registry named. All inputs byte-identical means the same answer, so a hit
 * costs one `lstat` per file and nothing else. It is process-wide because the
 * callers create this reader per operation rather than once per process, so a
 * memo inside the factory would be built fresh for every question asked.
 *
 * Only a settled `ok` result is remembered. A refusal is cheap to reach again
 * and often describes a moving target, and a digest mismatch already proves the
 * artifact and the registry disagree — remembering either would turn one
 * transient state into a lasting answer.
 */
function rememberedInventory(
  root: string,
  maxBytes: number,
  registry: string,
  identities: Map<string, string | null>,
): ActiveRuntimeManifestInventoryReadResult | null {
  const memo = inventoryMemos.get(root);
  if (!memo || memo.maxBytes !== maxBytes || memo.registry !== registry) return null;
  for (const artifact of memo.artifacts) {
    if (identities.get(artifact.target) !== artifact.identity) return null;
  }
  return memo.result;
}

function artifactTargets(
  root: string,
  result: ActiveRuntimeManifestInventoryReadResult,
): string[] {
  if (result.status !== 'ok') return [];
  return result.deployments.map((deployment) =>
    path.join(
      root,
      'releases',
      deployment.manifest.releaseSha,
      RUNTIME_MANIFEST_RELATIVE_PATH,
    ),
  );
}

async function readInventoryRemembered(
  root: string,
  rawInput: ActiveRuntimeManifestInventoryReadInput = {},
): Promise<ActiveRuntimeManifestInventoryReadResult> {
  const input = ActiveRuntimeManifestInventoryReadInputSchema.parse(rawInput);
  const registry = await fileIdentity(activeRuntimeManifestSetPath(root));
  if (registry !== null) {
    const memo = inventoryMemos.get(root);
    const identities = new Map<string, string | null>();
    for (const artifact of memo?.artifacts ?? []) {
      identities.set(artifact.target, await fileIdentity(artifact.target));
    }
    const remembered = rememberedInventory(root, input.maxBytes, registry, identities);
    if (remembered) return remembered;
  }
  const result = await readInventory(root, input);
  if (registry === null || result.status !== 'ok') return result;
  /*
   * The identities are taken after the read, so an artifact rewritten while it
   * was being read is remembered under its new identity and the next question
   * asks the files again. Rewriting one is already a contradiction the read
   * itself refuses: the registry records each manifest's digest, and a changed
   * artifact fails that check instead of reaching this line.
   */
  const artifacts: InventoryMemo['artifacts'] = [];
  for (const target of artifactTargets(root, result)) {
    const identity = await fileIdentity(target);
    if (identity === null) return result;
    artifacts.push({ target, identity });
  }
  if ((await fileIdentity(activeRuntimeManifestSetPath(root))) !== registry)
    return result;
  if (inventoryMemos.size >= INVENTORY_MEMO_LIMIT && !inventoryMemos.has(root)) {
    const oldest = inventoryMemos.keys().next();
    if (!oldest.done) inventoryMemos.delete(oldest.value);
  }
  inventoryMemos.set(root, { registry, artifacts, maxBytes: input.maxBytes, result });
  return result;
}

/** Internal lease-aware reader; caller must already hold the runtime registry lock. */
export function readActiveRuntimeManifestInventoryUnderLease(
  runtimeRoot: string,
  input?: ActiveRuntimeManifestInventoryReadInput,
): Promise<ActiveRuntimeManifestInventoryReadResult> {
  return readInventoryUnlocked(path.resolve(runtimeRoot), input);
}

/** Bind the trusted owner root once; remote requests contain only a byte budget. */
export function createActiveRuntimeManifestInventoryReader(input: {
  runtimeRoot: string;
}): ActiveRuntimeManifestInventoryReader {
  const runtimeRoot = path.resolve(z.string().min(1).parse(input.runtimeRoot));
  return (request) => readInventoryRemembered(runtimeRoot, request);
}
