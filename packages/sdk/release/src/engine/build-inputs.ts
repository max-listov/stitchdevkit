import path from 'node:path';
import { readDirentsOrEmpty } from '../../../src/fs-presence.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  type BuildDataSnapshot,
  buildDataFingerprints,
  pinBuildDataSnapshot,
} from '../build/build-data.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { releaseEnvironmentFor } from './release-binding.ts';

/**
 * Everything the node put in the data root, declared or not.
 *
 * Both halves are needed: a declared id with no bytes is an unsupplied input,
 * and bytes with no declaration are an undeclared one. Listing the directory —
 * rather than only looking up what the repository asked for — is what makes the
 * second half detectable at all.
 */
export async function pinDeclaredBuildData(
  options: Pick<ReleaseOptions, 'project' | 'buildDataRoot'>,
): Promise<BuildDataSnapshot[]> {
  const root = options.buildDataRoot;
  if (!root) return [];
  if (resolveBuildMode(options.project) !== 'portable-artifact') return [];
  const entries = await readDirentsOrEmpty(root);
  const present = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  return Promise.all(
    present.map((id) => pinBuildDataSnapshot({ id, root: path.join(root, id) })),
  );
}

/**
 * Every declared input this release is pinned to, data included.
 *
 * `release-identity/v1` is already "source × enumerated build inputs −
 * binding", so a pinned data snapshot needs no new object here: it is
 * enumerated. Merging it in this function rather than beside the build also
 * buys the drift check for free — the identity is resolved again after the
 * build, and data that moved underneath a running release fails the same
 * assertion that catches a provider whose fingerprint changed.
 */
export async function resolveBuildInputFingerprints(
  options: ReleaseOptions,
  input: { allowPendingContent?: boolean; assertPlan?: boolean } = {},
): Promise<Record<string, string>> {
  const selected = new Set(
    options.plan?.buildInputProviderIds ??
      options.project.buildInputs.map((item) => item.id),
  );
  const layout = createReleaseLayout(options);
  const releaseRoot = layout.releaseRoot;
  const environment = releaseEnvironmentFor(options);
  const entries = await Promise.all(
    options.project.buildInputs
      .filter((provider) => selected.has(provider.id))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(
        async (provider): Promise<[string, string]> => [
          provider.id,
          Sha256HexSchema.parse(
            await provider.fingerprint({
              project: options.project,
              sha: options.sha,
              releaseRoot,
              stateRoot: layout.stateRoot,
              environment,
            }),
          ),
        ],
      ),
  );
  if (entries.length !== selected.size) {
    const known = new Set(entries.map(([id]) => id));
    throw new Error(
      `Unknown selected build input provider(s): ${[...selected].filter((id) => !known.has(id)).join(', ')}`,
    );
  }
  const fingerprints = {
    ...Object.fromEntries(entries),
    ...buildDataFingerprints(await pinDeclaredBuildData(options)),
  };
  if (input.assertPlan !== false && options.plan?.buildInputFingerprints) {
    const pendingContentProviders = new Set(
      input.allowPendingContent &&
        options.project.content &&
        options.plan.contentActions?.includes(options.project.content.id)
        ? (options.project.content.buildInputProviderIds ?? [])
        : [],
    );
    const withoutPendingContent = (values: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(values).filter(([id]) => !pendingContentProviders.has(id)),
      );
    assertBuildInputFingerprints(
      withoutPendingContent(options.plan.buildInputFingerprints),
      withoutPendingContent(fingerprints),
      'between planning and candidate preparation',
    );
  }
  return fingerprints;
}

export function assertBuildInputFingerprints(
  expected: Record<string, string>,
  actual: Record<string, string>,
  boundary: string,
): void {
  const expectedEntries = Object.entries(expected).sort();
  const actualEntries = Object.entries(actual).sort();
  if (JSON.stringify(expectedEntries) !== JSON.stringify(actualEntries)) {
    throw new Error(
      `External build inputs changed ${boundary}; prepare a fresh candidate`,
    );
  }
}
