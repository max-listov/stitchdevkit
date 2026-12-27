import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { RetentionArtifact } from '../../release/capacity-retention-contract.ts';
import { pathExists } from '../layout.ts';
import { measureReleaseTreeFootprint } from '../release-tree-footprint.ts';

/** Read owned cache/staging children without selecting or deleting anything. */
export async function inventoryOwnedChildren(
  input: {
    artifactClass: RetentionArtifact['class'];
    ownerId: string;
    root: string;
    retainedEntries: number;
    validName: RegExp;
    ownBookkeeping?: ReadonlySet<string>;
    eligibleBefore?: number;
    expiryName?: RegExp;
    pinsFor?: (target: string, name: string) => Promise<RetentionArtifact['pins']>;
  },
  context: {
    stateRoot: string;
    previousArtifacts: ReadonlyMap<string, RetentionArtifact>;
  },
) {
  const retentionTargets = new Map<
    string,
    { target: string; identity: string; root: string }
  >();
  const reusedInventoryArtifacts = new Set<string>();
  const inspect = async (): Promise<RetentionArtifact[]> => {
    if (!(await pathExists(input.root))) return [];
    const rootStatus = await lstat(input.root);
    const [resolvedStateRoot, resolvedRoot] = await Promise.all([
      realpath(context.stateRoot),
      realpath(input.root),
    ]);
    const relativeRoot = path.relative(resolvedStateRoot, resolvedRoot);
    if (
      !rootStatus.isDirectory() ||
      rootStatus.isSymbolicLink() ||
      resolvedStateRoot !== path.resolve(context.stateRoot) ||
      resolvedRoot !== path.resolve(input.root) ||
      relativeRoot.startsWith('..') ||
      path.isAbsolute(relativeRoot)
    ) {
      return [
        {
          artifactId: `ambiguous-${canonicalDigest({ root: input.root }).slice(0, 32)}`,
          class: input.artifactClass,
          bytes: 0,
          digest: canonicalDigest({ ownerId: input.ownerId, status: 'ambiguous-root' }),
          createdAt: new Date(0).toISOString(),
          owner: 'ambiguous',
          lifecycle: 'retained',
          pins: [],
        },
      ];
    }
    const inspected = await Promise.all(
      (await readdir(input.root, { withFileTypes: true }))
        .filter((entry) => !input.ownBookkeeping?.has(entry.name))
        .map(async (entry) => {
          const target = path.join(input.root, entry.name);
          const metadata = await lstat(target);
          const pins: RetentionArtifact['pins'] = input.pinsFor
            ? await input.pinsFor(target, entry.name)
            : [];
          return { entry, target, metadata, pins };
        }),
    );
    inspected.sort(
      (left, right) =>
        right.metadata.mtimeMs - left.metadata.mtimeMs ||
        left.entry.name.localeCompare(right.entry.name),
    );
    return Promise.all(
      inspected.map(async (value, index) => {
        const createdAt = value.metadata.mtime.toISOString();
        const identity = canonicalDigest({
          class: input.artifactClass,
          ownerId: input.ownerId,
          name: value.entry.name,
          createdAt,
        });
        const artifactId = `${input.artifactClass}:${identity.slice(0, 40)}`;
        const owned =
          input.validName.test(value.entry.name) &&
          !value.metadata.isSymbolicLink() &&
          (value.metadata.isDirectory() || value.metadata.isFile());
        const expired =
          input.eligibleBefore !== undefined &&
          (!input.expiryName || input.expiryName.test(value.entry.name)) &&
          value.metadata.mtimeMs < input.eligibleBefore;
        const staging = input.expiryName?.test(value.entry.name) ?? false;
        const freshStaging = staging && !expired;
        const minimumRetained = index < input.retainedEntries && !expired;
        const lifecycle = freshStaging || minimumRetained ? 'retained' : 'eligible';
        const pins = [...value.pins];
        if (freshStaging) pins.push('unresolved-invocation');
        else if (minimumRetained) pins.push('minimum-generation');
        pins.sort();
        retentionTargets.set(artifactId, {
          target: value.target,
          identity,
          root: input.root,
        });
        const previous = context.previousArtifacts.get(artifactId);
        if (value.metadata.isDirectory() && lifecycle === 'retained' && previous) {
          reusedInventoryArtifacts.add(artifactId);
        }
        const bytes =
          value.metadata.isDirectory() && lifecycle === 'retained' && previous
            ? previous.bytes
            : value.metadata.isDirectory()
              ? (await measureReleaseTreeFootprint(value.target, 'strict')).bytes
              : value.metadata.size;
        return {
          artifactId,
          class: input.artifactClass,
          bytes,
          digest: canonicalDigest({ identity, bytes }),
          createdAt,
          owner: owned ? 'owned' : 'ambiguous',
          lifecycle,
          pins,
        } satisfies RetentionArtifact;
      }),
    );
  };

  const artifacts = await inspect();
  return {
    artifacts,
    targets: retentionTargets,
    reusedArtifactIds: reusedInventoryArtifacts,
  };
}
