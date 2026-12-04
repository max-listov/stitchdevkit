import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from './command.ts';
import { sdkPeerRanges } from './consumer-dependency-overrides.ts';
import { isMissing } from './fs-presence.ts';
import { readPackageImportInventory } from './package-import-inventory.ts';
import {
  assertPackageManagerSupply,
  PackageSupplyMetadataSchema,
} from './package-supply-contract.ts';

export const SdkMetadataSchema = PackageSupplyMetadataSchema.extend({
  name: z.string(),
  version: z.string(),
  os: z.array(z.string()).optional(),
  cpu: z.array(z.string()).optional(),
});
type SdkMetadata = z.infer<typeof SdkMetadataSchema>;

/** Resolve caches can outlive an install. A closer package on disk must never be hidden by them. */
async function nearestPackage(name: string, requester: string): Promise<string> {
  let directory = requester;
  while (true) {
    const candidate = path.join(directory, 'node_modules', name);
    try {
      await lstat(candidate);
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
      const parent = path.dirname(directory);
      if (parent === directory)
        throw new Error(`devkit-sdk-package-unavailable: ${name} from ${requester}`);
      directory = parent;
      continue;
    }
    // An existing broken install cannot fall back to a cached outer provider.
    return await realpath(candidate);
  }
}

/** A directory may hold a `package.json` that names no package (a module-type marker). */
const PackageNameSchema = z.object({ name: z.string().optional() });

async function packageOwner(entry: string, name: string) {
  let directory = path.dirname(entry);
  while (true) {
    try {
      const manifest: unknown = JSON.parse(
        await readFile(path.join(directory, 'package.json'), 'utf8'),
      );
      if (PackageNameSchema.parse(manifest).name === name)
        return { root: directory, metadata: SdkMetadataSchema.parse(manifest) };
    } catch (cause) {
      if (!isMissing(cause)) throw cause;
    }
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`devkit-sdk-owner-not-found: ${name}`);
    directory = parent;
  }
}

/** One fresh resolver run answers every request, so a resolve cache cannot conceal an install. */
const RESOLVER_PROGRAM =
  'console.log(JSON.stringify(JSON.parse(process.argv[1]).map(({ specifier, from }) => { try { return Bun.resolveSync(specifier, from); } catch { return null; } })));';
const RESOLVER_TIMEOUT_MS = 30_000;
const RESOLVER_OUTPUT_MAX_BYTES = 1024 * 1024;

async function resolveInFreshProcess(
  requests: ReadonlyArray<{ specifier: string; from: string }>,
  requester: string,
  bunExecutable: string,
): Promise<Array<string | null>> {
  const resolved = await runFiniteCommand({
    argv: [
      await realpath(bunExecutable),
      '--no-install',
      '--eval',
      RESOLVER_PROGRAM,
      '--',
      JSON.stringify(requests),
    ],
    cwd: requester,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RESOLVER_OUTPUT_MAX_BYTES } },
    timeoutMs: RESOLVER_TIMEOUT_MS,
  });
  if (resolved.exitCode !== 0)
    throw new Error(`devkit-sdk-resolver-failed: from ${requester}`);
  return z
    .array(z.string().nullable())
    .parse(JSON.parse(commandText(resolved, 'stdout', { trim: true })));
}

interface WantedSpecifier {
  /** The package the specifier belongs to. */
  name: string;
  specifier: string;
}

/**
 * Package export resolution is authoritative; Bun's ordinary outer install symlinks are allowed.
 * Each specifier resolves twice in one fresh process: from its package's own root, and from the
 * requester. They agree only when no alias, override or closer copy stands between them.
 */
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
      { specifier, from: rootOf(name) },
      { specifier, from: requester },
    ]),
    requester,
    bunExecutable,
  );
  const providers = [];
  for (const [index, { name, specifier }] of wanted.entries()) {
    const own = resolved[2 * index];
    const seen = resolved[2 * index + 1];
    if (!own || !seen)
      throw new Error(`devkit-sdk-package-unavailable: ${specifier} from ${requester}`);
    const entry = await realpath(own);
    const owner = await packageOwner(entry, name);
    const provider = await realpath(seen);
    if (owner.root !== rootOf(name) || provider !== entry)
      throw new Error(
        `devkit-sdk-shadow-provider-or-stale-resolution: ${specifier} from ${requester} resolves to ${provider}, ${
          provider.split(path.sep).includes('node_modules')
            ? 'a closer or stale copy of the package'
            : 'a path alias outside any installed package'
        }, instead of ${entry}`,
      );
    providers.push({ entry, ...owner });
  }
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

/** An explicit platform package is required on its named host, not on another target. */
function requiredOnThisHost(name: string): boolean {
  const target = /binding-(linux|darwin)-(x64|arm64)(?:-|$)/.exec(name);
  if (target && (target[1] !== process.platform || target[2] !== process.arch))
    return false;
  const libc = z
    .object({ header: z.object({ glibcVersionRuntime: z.string().optional() }) })
    .safeParse(process.report?.getReport());
  if (process.platform !== 'linux' || !libc.success) return true;
  if (name.endsWith('-musl')) return !libc.data.header.glibcVersionRuntime;
  if (name.endsWith('-gnu')) return Boolean(libc.data.header.glibcVersionRuntime);
  return true;
}

async function assertPinnedAt(
  name: string,
  version: string,
  requester: string,
): Promise<void> {
  const dependency = SdkMetadataSchema.parse(
    JSON.parse(
      await readFile(
        path.join(await nearestPackage(name, requester), 'package.json'),
        'utf8',
      ),
    ),
  );
  if (dependency.name !== name || dependency.version !== version)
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
): Promise<void> {
  const peer = SdkMetadataSchema.parse(
    JSON.parse(
      await readFile(
        path.join(await nearestPackage(name, requester), 'package.json'),
        'utf8',
      ),
    ),
  );
  if (peer.name !== name || !Bun.semver.satisfies(peer.version, range))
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
): Promise<void> {
  assertPackageManagerSupply(metadata);
  const inventory = await readPackageImportInventory(sdkRoot, metadata);
  const wanted: WantedSpecifier[] = [];
  for (const [name, version] of Object.entries(metadata.dependencies ?? {})) {
    await assertPinnedAt(name, version, sdkRoot);
    for (const specifier of inventory.imports[name] ?? [])
      wanted.push({ name, specifier });
  }
  for (const [name, range] of Object.entries(sdkPeerRanges(metadata))) {
    await assertPeerSatisfiedAt(name, range, sdkRoot);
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
    if (provider?.metadata.version !== version)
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
