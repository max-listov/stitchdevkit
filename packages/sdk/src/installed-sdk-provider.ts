import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import {
  type PreviewPin,
  previewVersionAgreesWithPin,
  sdkPeerRanges,
} from './consumer-dependency-overrides.ts';
import { readPackageImportInventory } from './package-import-inventory.ts';
import { assertPackageManagerSupply } from './package-supply-contract.ts';
import {
  nearestPackage,
  requiredOnThisHost,
  resolveInFreshProcess,
  SdkMetadataSchema,
  verifyProviderResolution,
} from './sdk-provider-resolution.ts';

type SdkMetadata = z.infer<typeof SdkMetadataSchema>;

interface WantedSpecifier {
  /** The package the specifier belongs to. */
  name: string;
  specifier: string;
}

/** Each specifier resolves twice in one fresh process: through its package's exports, and from the requester. */
async function installedProviders(
  requester: string,
  bunExecutable: string,
  wanted: readonly WantedSpecifier[],
) {
  if (!path.isAbsolute(bunExecutable))
    throw new Error('devkit-sdk-resolver-runtime-must-be-absolute');
  const roots = new Map<string, string>();
  for (const { name } of wanted)
    if (!roots.has(name)) roots.set(name, await nearestPackage(name, requester));
  const rootOf = (name: string) => {
    const root = roots.get(name);
    if (root === undefined) throw new Error(`devkit-sdk-package-unavailable: ${name}`);
    return root;
  };
  const resolved = await resolveInFreshProcess(
    wanted.flatMap(({ name, specifier }) => [
      { specifier, exportsOf: { name, root: rootOf(name) } },
      { specifier, from: requester },
    ]),
    requester,
    bunExecutable,
  );
  const providers = [];
  for (const [index, { name, specifier }] of wanted.entries())
    providers.push(
      await verifyProviderResolution({
        name,
        specifier,
        requester,
        expectedRoot: rootOf(name),
        own: resolved[2 * index],
        seen: resolved[2 * index + 1],
      }),
    );
  return providers;
}

export async function installedSdk(
  name: string,
  requester: string,
  bunExecutable = process.execPath,
  specifier = name,
) {
  const [provider] = await installedProviders(requester, bunExecutable, [
    { name, specifier },
  ]);
  if (!provider) throw new Error(`devkit-sdk-package-unavailable: ${name}`);
  return provider;
}

/** Whether an installed dependency matches `version` directly or through an intact preview pin. */
export function installedDependencyMatchesPin(
  name: string,
  installedVersion: string,
  version: string,
  previews?: ReadonlyMap<string, PreviewPin>,
): boolean {
  if (installedVersion === version) return true;
  const preview = previews?.get(name);
  return (
    preview?.status === 'intact' &&
    installedVersion === preview.version &&
    previewVersionAgreesWithPin(preview.version, version)
  );
}

/** Whether an installed peer satisfies `range` directly or through an intact preview pin. */
export function installedPeerMatchesRange(
  name: string,
  installedVersion: string,
  range: string,
  previews?: ReadonlyMap<string, PreviewPin>,
): boolean {
  if (Bun.semver.satisfies(installedVersion, range)) return true;
  const preview = previews?.get(name);
  return (
    preview?.status === 'intact' &&
    installedVersion === preview.version &&
    previewVersionAgreesWithPin(preview.version, range)
  );
}

async function assertPinnedAt(
  name: string,
  version: string,
  requester: string,
  previews?: ReadonlyMap<string, PreviewPin>,
): Promise<void> {
  const dependency = SdkMetadataSchema.parse(
    JSON.parse(
      await readFile(
        path.join(await nearestPackage(name, requester), 'package.json'),
        'utf8',
      ),
    ),
  );
  if (
    dependency.name !== name ||
    !installedDependencyMatchesPin(name, dependency.version, version, previews)
  )
    throw new Error(
      `devkit-sdk-dependency-version-mismatch: ${name}@${dependency.version} !== ${version}`,
    );
}

/**
 * A required peer is the project's own copy: the nearest installed one has to be in the range the
 * SDK asks for, and the resolution check that follows judges that the SDK and the project reach the same one.
 */
async function assertPeerSatisfiedAt(
  name: string,
  range: string,
  requester: string,
  previews?: ReadonlyMap<string, PreviewPin>,
): Promise<void> {
  const peer = SdkMetadataSchema.parse(
    JSON.parse(
      await readFile(
        path.join(await nearestPackage(name, requester), 'package.json'),
        'utf8',
      ),
    ),
  );
  if (
    peer.name !== name ||
    !installedPeerMatchesRange(name, peer.version, range, previews)
  )
    throw new Error(
      `devkit-sdk-peer-version-mismatch: ${name}@${peer.version} does not satisfy ${range}`,
    );
}

/**
 * Inspect what the tool's own imports resolve, including root overrides and closer shadows.
 * The imports are the ones the packer recorded in the archive, never a scan of the installed tree.
 */
export async function assertInstalledSdkDependencyPins(
  sdkRoot: string,
  metadata: SdkMetadata,
  bunExecutable = process.execPath,
  previews?: ReadonlyMap<string, PreviewPin>,
): Promise<void> {
  assertPackageManagerSupply(metadata);
  const inventory = await readPackageImportInventory(sdkRoot, metadata);
  const wanted: WantedSpecifier[] = [];
  for (const [name, version] of Object.entries(metadata.dependencies ?? {})) {
    await assertPinnedAt(name, version, sdkRoot, previews);
    for (const specifier of inventory.imports[name] ?? [])
      wanted.push({ name, specifier });
  }
  for (const [name, range] of Object.entries(sdkPeerRanges(metadata))) {
    await assertPeerSatisfiedAt(name, range, sdkRoot, previews);
    for (const specifier of inventory.imports[name] ?? [])
      wanted.push({ name, specifier });
  }
  const platform = Object.entries(metadata.optionalDependencies ?? {}).filter(([name]) =>
    requiredOnThisHost(name),
  );
  for (const [name] of platform) wanted.push({ name, specifier: name });
  const providers = await installedProviders(sdkRoot, bunExecutable, wanted);
  for (const [name, version] of platform) {
    const provider = providers[wanted.findIndex((item) => item.name === name)];
    if (
      provider === undefined ||
      !installedDependencyMatchesPin(name, provider.metadata.version, version, previews)
    )
      throw new Error(`devkit-sdk-dependency-version-mismatch: ${name}`);
  }
}

/**
 * A required peer is the application's own copy, so every requester of the application has to
 * reach the one the SDK reaches: a manifest that declares its own version of the library gets a
 * nested second copy, and the SDK's schemas then meet the application's under two classes. The
 * SDK's side alone never shows it, since from the SDK the library resolves the same way either way.
 * Every requester is judged, none is skipped for the others agreeing, and all refusals come at once.
 */
export async function assertApplicationSharesPeers(input: {
  sdkRoot: string;
  metadata: SdkMetadata;
  /** The directories of the application's manifests that declare the SDK or the peer. */
  requesters: readonly string[];
  bunExecutable?: string;
}): Promise<void> {
  const bunExecutable = input.bunExecutable ?? process.execPath;
  if (!path.isAbsolute(bunExecutable))
    throw new Error('devkit-sdk-resolver-runtime-must-be-absolute');
  const peers = Object.keys(sdkPeerRanges(input.metadata));
  if (peers.length === 0 || input.requesters.length === 0) return;
  const inventory = await readPackageImportInventory(input.sdkRoot, input.metadata);
  const specifiers = peers.flatMap((name) => inventory.imports[name] ?? [name]);
  const resolved = await resolveInFreshProcess(
    specifiers.flatMap((specifier) =>
      [input.sdkRoot, ...input.requesters].map((from) => ({ specifier, from })),
    ),
    input.sdkRoot,
    bunExecutable,
  );
  const width = input.requesters.length + 1;
  const copies: string[] = [];
  for (const [index, specifier] of specifiers.entries()) {
    const own = resolved[index * width];
    if (!own)
      throw new Error(
        `devkit-sdk-package-unavailable: ${specifier} from ${input.sdkRoot}`,
      );
    const sdkCopy = await realpath(own);
    for (const [at, requester] of input.requesters.entries()) {
      const seen = resolved[index * width + 1 + at];
      if (!seen)
        throw new Error(`devkit-sdk-package-unavailable: ${specifier} from ${requester}`);
      const copy = await realpath(seen);
      if (copy !== sdkCopy)
        copies.push(`${specifier} from ${requester} is ${copy}, the SDK's is ${sdkCopy}`);
    }
  }
  if (copies.length > 0)
    throw new Error(
      `devkit-sdk-peer-second-copy: ${copies.join('; ')}; the application holds one copy of what the SDK takes as a peer, so declare the version in that range in the manifest of each requester named`,
    );
}
