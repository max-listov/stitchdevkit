import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { LoadedReleaseContext } from './accountability/inspect.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from './command.ts';
import { sdkDependencyPins, sdkPeerRanges } from './consumer-dependency-overrides.ts';
import { resolveConsumerInstallRoots } from './consumer-install-roots.ts';
import {
  assertConsumerSdkTopology,
  declaringManifests,
} from './consumer-sdk-topology.ts';
import {
  type ApplicationImportScan,
  assertNoUndeclaredSdkImports,
  findUndeclaredSdkImports,
} from './consumer-update/application-imports.ts';
import { fileSpec } from './consumer-update/paths.ts';
import {
  assertInstalledSdkFiles,
  extractFrozenPackageArchive,
  listSdkOwnedFiles,
} from './frozen-package-archive.ts';
import { isMissing } from './fs-presence.ts';
import {
  assertApplicationSharesPeers,
  assertInstalledSdkDependencyPins,
  installedSdk,
  SdkMetadataSchema,
} from './installed-sdk-provider.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { readPackageImportInventory } from './package-import-inventory.ts';
import {
  assertPackageManagerSupply,
  packageSupplyOf,
} from './package-supply-contract.ts';
import {
  assertFrozenPackageContract,
  assertPackedPackageContract,
  readPackedPackageManifest,
} from './packed-package.ts';
import type { DevKitSuiteManifest } from './suite.ts';

type ResolvedSdk = Awaited<ReturnType<typeof installedSdk>>;

const PackageNameSchema = z.object({ name: z.string().optional() });
const RESOLVER_PROGRAM =
  'console.log(JSON.stringify(JSON.parse(process.argv[1]).map(({ specifier, from }) => { try { return Bun.resolveSync(specifier, from); } catch { return null; } })));';
const RESOLVER_TIMEOUT_MS = 30_000;
const RESOLVER_OUTPUT_MAX_BYTES = 1024 * 1024;

interface ResolveRequest {
  readonly specifier: string;
  readonly from: string;
}

interface WantedSpecifier {
  readonly name: string;
  readonly specifier: string;
}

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
    return await realpath(candidate);
  }
}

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

async function resolveInFreshProcess(
  requests: readonly ResolveRequest[],
  cwd: string,
  bunExecutable: string,
): Promise<Array<string | null>> {
  if (!path.isAbsolute(bunExecutable))
    throw new Error('devkit-sdk-resolver-runtime-must-be-absolute');
  if (requests.length === 0) return [];
  const resolved = await runFiniteCommand({
    argv: [
      await realpath(bunExecutable),
      '--no-install',
      '--eval',
      RESOLVER_PROGRAM,
      '--',
      JSON.stringify(requests),
    ],
    cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RESOLVER_OUTPUT_MAX_BYTES } },
    timeoutMs: RESOLVER_TIMEOUT_MS,
  });
  if (resolved.exitCode !== 0) throw new Error(`devkit-sdk-resolver-failed: from ${cwd}`);
  return z
    .array(z.string().nullable())
    .parse(JSON.parse(commandText(resolved, 'stdout', { trim: true })));
}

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

async function verifyProviderResolution(input: {
  name: string;
  specifier: string;
  requester: string;
  expectedRoot: string;
  own: string | null | undefined;
  seen: string | null | undefined;
}): Promise<ResolvedSdk> {
  if (!input.own || !input.seen)
    throw new Error(
      `devkit-sdk-package-unavailable: ${input.specifier} from ${input.requester}`,
    );
  const [entry, provider] = await Promise.all([
    realpath(input.own),
    realpath(input.seen),
  ]);
  const owner = await packageOwner(entry, input.name);
  if (owner.root !== input.expectedRoot || provider !== entry)
    throw new Error(
      `devkit-sdk-shadow-provider-or-stale-resolution: ${input.specifier} from ${input.requester} resolves to ${provider}, ${
        provider.split(path.sep).includes('node_modules')
          ? 'a closer or stale copy of the package'
          : 'a path alias outside any installed package'
      }, instead of ${entry}`,
    );
  return { entry, ...owner };
}

/** Resolve every declaring boundary's installed SDK in one fresh Bun process. */
async function resolveInstalledSdks<T extends { name: string; packageFile: string }>(
  items: readonly T[],
  consumerRoot: string,
  bunExecutable: string,
): Promise<Array<{ item: T; sdk: ResolvedSdk }>> {
  if (items.length === 0) return [];
  if (items.length === 1) {
    const first = items[0];
    if (!first) return [];
    const sdk = await installedSdk(
      first.name,
      path.dirname(first.packageFile),
      bunExecutable,
    );
    return [{ item: first, sdk }];
  }
  if (!path.isAbsolute(bunExecutable))
    throw new Error('devkit-sdk-resolver-runtime-must-be-absolute');
  const requesters = items.map((item) => path.dirname(item.packageFile));
  const rootOutcomes = await Promise.allSettled(
    items.map((item, index) => nearestPackage(item.name, requesters[index] ?? '')),
  );
  const roots: string[] = [];
  for (const outcome of rootOutcomes) {
    if (outcome.status === 'rejected') throw outcome.reason;
    roots.push(outcome.value);
  }
  const resolved = await resolveInFreshProcess(
    items.flatMap((item, index) => [
      { specifier: item.name, from: roots[index] ?? '' },
      { specifier: item.name, from: requesters[index] ?? '' },
    ]),
    consumerRoot,
    bunExecutable,
  );
  const results: Array<{ item: T; sdk: ResolvedSdk }> = [];
  for (const [index, item] of items.entries()) {
    const sdk = await verifyProviderResolution({
      name: item.name,
      specifier: item.name,
      requester: requesters[index] ?? '',
      expectedRoot: roots[index] ?? '',
      own: resolved[2 * index],
      seen: resolved[2 * index + 1],
    });
    results.push({ item, sdk });
  }
  return results;
}

interface SdkPinPlan {
  readonly sdk: ResolvedSdk;
  readonly inventory: Awaited<ReturnType<typeof readPackageImportInventory>>;
  readonly wanted: readonly WantedSpecifier[];
  readonly roots: ReadonlyMap<string, string>;
  readonly platform: ReadonlyArray<readonly [string, string]>;
}

async function prepareSdkPinPlan(sdk: ResolvedSdk): Promise<SdkPinPlan> {
  assertPackageManagerSupply(sdk.metadata);
  const inventory = await readPackageImportInventory(sdk.root, sdk.metadata);
  const wanted: WantedSpecifier[] = [];
  const roots = new Map<string, string>();
  const dependencyEntries = Object.entries(sdk.metadata.dependencies ?? {});
  const peerEntries = Object.entries(sdkPeerRanges(sdk.metadata));
  const platform = Object.entries(sdk.metadata.optionalDependencies ?? {}).filter(
    ([name]) => requiredOnThisHost(name),
  );
  for (const [name, version] of dependencyEntries) {
    const root = await nearestPackage(name, sdk.root);
    roots.set(name, root);
    const dependency = SdkMetadataSchema.parse(
      JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
    );
    if (dependency.name !== name || dependency.version !== version)
      throw new Error(
        `devkit-sdk-dependency-version-mismatch: ${name}@${dependency.version} !== ${version}`,
      );
    for (const specifier of inventory.imports[name] ?? [])
      wanted.push({ name, specifier });
  }
  for (const [name, range] of peerEntries) {
    const root = roots.get(name) ?? (await nearestPackage(name, sdk.root));
    roots.set(name, root);
    const peer = SdkMetadataSchema.parse(
      JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
    );
    if (peer.name !== name || !Bun.semver.satisfies(peer.version, range))
      throw new Error(
        `devkit-sdk-peer-version-mismatch: ${name}@${peer.version} does not satisfy ${range}`,
      );
    for (const specifier of inventory.imports[name] ?? [])
      wanted.push({ name, specifier });
  }
  for (const [name] of platform) {
    if (!roots.has(name)) roots.set(name, await nearestPackage(name, sdk.root));
    wanted.push({ name, specifier: name });
  }
  return { sdk, inventory, wanted, roots, platform };
}

async function peerRequestersForBoundary(input: {
  boundary: string;
  items: ReadonlyArray<{ packageFile: string }>;
  packageRoots: ReadonlyMap<string, string>;
  sdkPeers: Readonly<Record<string, string>>;
}): Promise<string[]> {
  const peerNames = new Set(Object.keys(input.sdkPeers));
  const requesters = await declaringManifests({
    boundary: input.boundary,
    declaringFiles: input.items
      .filter((other) => input.packageRoots.get(other.packageFile) === input.boundary)
      .map((other) => other.packageFile),
    packageContents: {},
    peerNames: Object.keys(input.sdkPeers),
  });
  return requesters
    .filter((manifest) =>
      Object.values(manifest.sections).some((entries) =>
        Object.keys(entries ?? {}).some((name) => peerNames.has(name)),
      ),
    )
    .map((manifest) => path.dirname(manifest.file));
}

async function verifyBatchedPinPlan(
  plan: SdkPinPlan,
  slice: ReadonlyArray<string | null>,
): Promise<void> {
  const providers: ResolvedSdk[] = [];
  for (const [index, { name, specifier }] of plan.wanted.entries()) {
    const expectedRoot = plan.roots.get(name);
    if (expectedRoot === undefined)
      throw new Error(`devkit-sdk-package-unavailable: ${name}`);
    providers.push(
      await verifyProviderResolution({
        name,
        specifier,
        requester: plan.sdk.root,
        expectedRoot,
        own: slice[2 * index],
        seen: slice[2 * index + 1],
      }),
    );
  }
  for (const [name, version] of plan.platform) {
    const provider = providers[plan.wanted.findIndex((item) => item.name === name)];
    if (provider?.metadata.version !== version)
      throw new Error(`devkit-sdk-dependency-version-mismatch: ${name}`);
  }
}

async function verifyBatchedPeerPlan(input: {
  sdkRoot: string;
  specifiers: readonly string[];
  requesters: readonly string[];
  slice: ReadonlyArray<string | null>;
}): Promise<void> {
  const width = input.requesters.length + 1;
  const copies: string[] = [];
  for (const [index, specifier] of input.specifiers.entries()) {
    const own = input.slice[index * width];
    if (!own)
      throw new Error(
        `devkit-sdk-package-unavailable: ${specifier} from ${input.sdkRoot}`,
      );
    const sdkCopy = await realpath(own);
    for (const [at, requester] of input.requesters.entries()) {
      const seen = input.slice[index * width + 1 + at];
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

/**
 * Candidate admission inspects the supplied library, never application dependencies. The
 * result is what the verified SDK asks of the installation, which the application must not
 * override: every name it declares with its exact version or range, and apart from them the
 * required peers, which are the application's own copies.
 */
export async function assertSuiteDependencies(input: {
  suiteRoot: string;
  suite: DevKitSuiteManifest;
}): Promise<{
  dependencies: Readonly<Record<string, string>>;
  peers: Readonly<Record<string, string>>;
}> {
  const pins: Record<string, string> = {};
  const peers: Record<string, string> = {};
  for (const entry of input.suite.packages) {
    const verified = await assertPackedPackageContract({
      archivePath: path.join(input.suiteRoot, entry.archive),
      expectedName: entry.name,
      expectedVersion: input.suite.version,
    });
    Object.assign(pins, sdkDependencyPins(verified));
    Object.assign(peers, sdkPeerRanges(verified));
  }
  return { dependencies: pins, peers };
}

/** What the doctor reports of the SDK installations, and the step it names when one is due. */
interface SdkDependencyCheck {
  status: 'passed' | 'failed';
  detail: string;
  blocking: boolean;
  nextStep?: string;
}

/** Shared verification of installed SDK bytes (optional), dependency pins and peer-sharing across every boundary. */
async function verifyInstalledSdkPinsAndPeers(input: {
  consumerRoot: string;
  items: ReadonlyArray<{ name: string; packageFile: string; nextSpec: string }>;
  packageRoots: ReadonlyMap<string, string>;
  resolvedSdks: ReadonlyArray<{
    item: { name: string; packageFile: string };
    sdk: ResolvedSdk;
  }>;
  sdkPeers: Readonly<Record<string, string>>;
  bunExecutable: string;
  frozenRoot?: string;
}): Promise<number> {
  const uniqueSdks: ResolvedSdk[] = [];
  const seenSdkRoots = new Set<string>();
  const uniqueBoundaries: Array<{ boundary: string; sdk: ResolvedSdk }> = [];
  const seenBoundaries = new Set<string>();
  for (const { item, sdk } of input.resolvedSdks) {
    if (!seenSdkRoots.has(sdk.root)) {
      seenSdkRoots.add(sdk.root);
      uniqueSdks.push(sdk);
    }
    const boundary = input.packageRoots.get(item.packageFile);
    if (boundary !== undefined && !seenBoundaries.has(boundary)) {
      seenBoundaries.add(boundary);
      uniqueBoundaries.push({ boundary, sdk });
    }
  }
  const expectedFiles =
    input.frozenRoot !== undefined
      ? await listSdkOwnedFiles(input.frozenRoot)
      : undefined;
  const frozenRoot = input.frozenRoot;

  if (uniqueSdks.length <= 1 && uniqueBoundaries.length <= 1) {
    const onlySdk = uniqueSdks[0];
    const onlyBoundary = uniqueBoundaries[0];
    const [filesOutcome, pinsOutcome, peersOutcome] = await Promise.allSettled([
      onlySdk && frozenRoot !== undefined
        ? assertInstalledSdkFiles(onlySdk.root, frozenRoot, { expectedFiles })
        : Promise.resolve(),
      onlySdk
        ? assertInstalledSdkDependencyPins(
            onlySdk.root,
            onlySdk.metadata,
            input.bunExecutable,
          )
        : Promise.resolve(),
      onlyBoundary
        ? peerRequestersForBoundary({
            boundary: onlyBoundary.boundary,
            items: input.items,
            packageRoots: input.packageRoots,
            sdkPeers: input.sdkPeers,
          }).then((requesters) =>
            assertApplicationSharesPeers({
              sdkRoot: onlyBoundary.sdk.root,
              metadata: onlyBoundary.sdk.metadata,
              requesters,
              bunExecutable: input.bunExecutable,
            }),
          )
        : Promise.resolve(),
    ]);
    if (filesOutcome.status === 'rejected') throw filesOutcome.reason;
    if (pinsOutcome.status === 'rejected') throw pinsOutcome.reason;
    if (peersOutcome.status === 'rejected') throw peersOutcome.reason;
    return uniqueSdks.length;
  }

  if (!path.isAbsolute(input.bunExecutable))
    throw new Error('devkit-sdk-resolver-runtime-must-be-absolute');

  const filesTask = Promise.allSettled(
    uniqueSdks.map((sdk) =>
      frozenRoot !== undefined
        ? assertInstalledSdkFiles(sdk.root, frozenRoot, { expectedFiles })
        : Promise.resolve(),
    ),
  );
  const [pinPlanOutcomes, requesterOutcomes] = await Promise.all([
    Promise.allSettled(uniqueSdks.map((sdk) => prepareSdkPinPlan(sdk))),
    Promise.allSettled(
      uniqueBoundaries.map(({ boundary }) =>
        peerRequestersForBoundary({
          boundary,
          items: input.items,
          packageRoots: input.packageRoots,
          sdkPeers: input.sdkPeers,
        }),
      ),
    ),
  ]);

  const pinPlansByRoot = new Map<string, PromiseSettledResult<SdkPinPlan>>();
  const pinSlices = new Map<string, { start: number; count: number }>();
  const requests: ResolveRequest[] = [];
  for (const [index, sdk] of uniqueSdks.entries()) {
    const outcome = pinPlanOutcomes[index];
    if (!outcome) continue;
    pinPlansByRoot.set(sdk.root, outcome);
    if (outcome.status !== 'fulfilled') continue;
    const plan = outcome.value;
    const start = requests.length;
    for (const { name, specifier } of plan.wanted) {
      const root = plan.roots.get(name);
      if (root === undefined) continue;
      requests.push({ specifier, from: root }, { specifier, from: sdk.root });
    }
    pinSlices.set(sdk.root, { start, count: requests.length - start });
  }

  const peerChecksByBoundary = new Map<
    string,
    {
      sdkRoot: string;
      specifiers: string[];
      requesters: string[];
      start: number;
      count: number;
    }
  >();
  const peerOutcomesByBoundary = new Map<string, PromiseSettledResult<string[]>>();
  for (const [index, { boundary, sdk }] of uniqueBoundaries.entries()) {
    const outcome = requesterOutcomes[index];
    if (!outcome) continue;
    peerOutcomesByBoundary.set(boundary, outcome);
    if (outcome.status !== 'fulfilled') continue;
    const requesters = outcome.value;
    const peers = Object.keys(sdkPeerRanges(sdk.metadata));
    if (peers.length === 0 || requesters.length === 0) continue;
    const pinOutcome = pinPlansByRoot.get(sdk.root);
    const inventory =
      pinOutcome?.status === 'fulfilled'
        ? pinOutcome.value.inventory
        : await readPackageImportInventory(sdk.root, sdk.metadata);
    const specifiers = peers.flatMap((name) => inventory.imports[name] ?? [name]);
    const start = requests.length;
    for (const specifier of specifiers) {
      for (const from of [sdk.root, ...requesters]) requests.push({ specifier, from });
    }
    peerChecksByBoundary.set(boundary, {
      sdkRoot: sdk.root,
      specifiers,
      requesters,
      start,
      count: requests.length - start,
    });
  }

  const [fileOutcomes, [resolvedOutcome]] = await Promise.all([
    filesTask,
    Promise.allSettled([
      resolveInFreshProcess(requests, input.consumerRoot, input.bunExecutable),
    ]),
  ]);

  const fileOutcomeByRoot = new Map(
    uniqueSdks.map((sdk, index): [string, PromiseSettledResult<void> | undefined] => [
      sdk.root,
      fileOutcomes[index],
    ]),
  );
  const checked = new Set<string>();
  const boundariesShared = new Set<string>();
  for (const { item, sdk } of input.resolvedSdks) {
    if (!checked.has(sdk.root)) {
      const fileOutcome = fileOutcomeByRoot.get(sdk.root);
      if (fileOutcome?.status === 'rejected') throw fileOutcome.reason;
      const pinOutcome = pinPlansByRoot.get(sdk.root);
      if (pinOutcome?.status === 'rejected') throw pinOutcome.reason;
      if (resolvedOutcome.status === 'rejected') throw resolvedOutcome.reason;
      const slice = pinSlices.get(sdk.root);
      if (pinOutcome?.status === 'fulfilled' && slice) {
        await verifyBatchedPinPlan(
          pinOutcome.value,
          resolvedOutcome.value.slice(slice.start, slice.start + slice.count),
        );
      }
      checked.add(sdk.root);
    }
    const boundary = input.packageRoots.get(item.packageFile);
    if (boundary === undefined || boundariesShared.has(boundary)) continue;
    boundariesShared.add(boundary);
    const peerOutcome = peerOutcomesByBoundary.get(boundary);
    if (peerOutcome?.status === 'rejected') throw peerOutcome.reason;
    const peerCheck = peerChecksByBoundary.get(boundary);
    if (peerCheck) {
      if (resolvedOutcome.status === 'rejected') throw resolvedOutcome.reason;
      await verifyBatchedPeerPlan({
        sdkRoot: peerCheck.sdkRoot,
        specifiers: peerCheck.specifiers,
        requesters: peerCheck.requesters,
        slice: resolvedOutcome.value.slice(
          peerCheck.start,
          peerCheck.start + peerCheck.count,
        ),
      });
    }
  }
  return checked.size;
}

function unjudgedImportsSuffix(
  root: string,
  applicationImports: ApplicationImportScan | undefined,
): string {
  return applicationImports?.judged === false
    ? `; the application's imports were not judged: ${root} is not a Git work tree`
    : '';
}

async function assertNpmConsumerSdkDependencies(
  loaded: LoadedReleaseContext,
  version: string,
  bunExecutable: string,
): Promise<SdkDependencyCheck> {
  const artifact = loaded.dependencies.find(
    (entry) => entry.name === DEVKIT_PACKAGE_NAME,
  );
  if (artifact?.source !== 'npm')
    throw new Error('DevKit npm package absent from consumer declarations');
  if (loaded.dependencies.length !== 1)
    throw new Error(
      `devkit-sdk-package-set-invalid: current supply contains only ${DEVKIT_PACKAGE_NAME}`,
    );
  const items = artifact.packageFiles.map((relative) => ({
    name: artifact.name,
    packageFile: path.resolve(loaded.root, relative),
    nextSpec:
      artifact.devDelivery !== undefined
        ? (artifact.declaredSpecs?.[relative] ?? version)
        : version,
  }));
  const topology = await resolveConsumerInstallRoots(
    loaded.root,
    items.map((item) => item.packageFile),
  );
  const rawResolved = await resolveInstalledSdks(items, loaded.root, bunExecutable);
  let sdkDependencies: Readonly<Record<string, string>> | null = null;
  let sdkPeers: Readonly<Record<string, string>> | null = null;
  const resolvedSdks: Array<{
    item: (typeof items)[number];
    sdk: ResolvedSdk;
  }> = [];

  for (const { item, sdk } of rawResolved) {
    if (sdk.metadata.name !== item.name || sdk.metadata.version !== version)
      throw new Error(`devkit-sdk-installed-identity-mismatch: ${item.packageFile}`);
    const supply = packageSupplyOf(sdk.metadata);
    if (supply === 'unclassified')
      throw new Error(
        `devkit-package-supply-unclassified: DevKit ${version} does not declare the current supply`,
      );
    assertPackageManagerSupply(sdk.metadata);
    const currentDeps = sdkDependencyPins(sdk.metadata);
    const currentPeers = sdkPeerRanges(sdk.metadata);
    if (sdkDependencies === null || sdkPeers === null) {
      sdkDependencies = currentDeps;
      sdkPeers = currentPeers;
    } else if (
      JSON.stringify(currentDeps) !== JSON.stringify(sdkDependencies) ||
      JSON.stringify(currentPeers) !== JSON.stringify(sdkPeers)
    ) {
      throw new Error(`devkit-sdk-installed-identity-mismatch: ${item.packageFile}`);
    }
    resolvedSdks.push({ item, sdk });
  }
  if (sdkDependencies === null || sdkPeers === null) {
    throw new Error('DevKit npm package absent from consumer declarations');
  }

  const [topologyOutcome, importsOutcome] = await Promise.allSettled([
    assertConsumerSdkTopology({
      items,
      packageRoots: topology.packageRoots,
      packageContents: {},
      sdkDependencies,
      sdkPeers,
    }),
    findUndeclaredSdkImports({
      consumerRoot: loaded.root,
      sdkDependencies,
    }),
  ]);
  if (topologyOutcome.status === 'rejected') throw topologyOutcome.reason;
  if (importsOutcome.status === 'rejected') throw importsOutcome.reason;
  const applicationImports = importsOutcome.value;
  assertNoUndeclaredSdkImports(applicationImports);

  const installationCount = await verifyInstalledSdkPinsAndPeers({
    consumerRoot: loaded.root,
    items,
    packageRoots: topology.packageRoots,
    resolvedSdks,
    sdkPeers,
    bunExecutable,
  });

  return {
    status: 'passed',
    blocking: false,
    detail: `DevKit npm SDK contract, dependency pins and the application's copy of its peers verified in ${installationCount} installation(s)${unjudgedImportsSuffix(loaded.root, applicationImports)}`,
  };
}

/** Every declaring boundary loads verified SDK bytes and its qualified tool dependencies. */
export async function assertConsumerSdkDependencies(
  loaded: LoadedReleaseContext,
  bunExecutable = process.execPath,
): Promise<SdkDependencyCheck> {
  if (loaded.releaseError || !loaded.release)
    throw new Error(
      `Installed release invalid: ${loaded.releaseError?.message ?? 'verification unavailable'}`,
    );
  const release = loaded.release;
  if (release.source === 'npm') {
    return await assertNpmConsumerSdkDependencies(loaded, release.version, bunExecutable);
  }
  const artifact = loaded.dependencies.find(
    (entry) => entry.name === DEVKIT_PACKAGE_NAME,
  );
  if (artifact?.source !== 'origin-suite')
    throw new Error('DevKit package absent from receipt');
  const version = release.version;
  const supply = packageSupplyOf(await readPackedPackageManifest(artifact.archivePath));
  if (supply === 'unclassified')
    throw new Error(
      `devkit-package-supply-unclassified: DevKit ${version} does not declare the current supply`,
    );
  if (loaded.dependencies.length !== 1)
    throw new Error(
      `devkit-sdk-package-set-invalid: current supply contains only ${DEVKIT_PACKAGE_NAME}`,
    );
  const items = artifact.packageFiles.map((relative) => {
    const packageFile = path.resolve(loaded.root, relative);
    return {
      name: artifact.name,
      packageFile,
      nextSpec: fileSpec(packageFile, artifact.archivePath),
    };
  });
  const topology = await resolveConsumerInstallRoots(
    loaded.root,
    items.map((item) => item.packageFile),
  );
  // One frozen extraction serves the contract and the byte comparison of every installation.
  const frozen = await extractFrozenPackageArchive({
    archivePath: artifact.archivePath,
    expectedSha256: release.archiveSha256,
  });
  let installationCount = 0;
  let applicationImports: ApplicationImportScan | undefined;
  try {
    const verified = await assertFrozenPackageContract({
      expectedName: DEVKIT_PACKAGE_NAME,
      expectedVersion: version,
      frozen,
    });
    const sdkDependencies = sdkDependencyPins(verified);
    const sdkPeers = sdkPeerRanges(verified);
    const [topologyOutcome, importsOutcome, resolvedSdksOutcome] =
      await Promise.allSettled([
        assertConsumerSdkTopology({
          items,
          packageRoots: topology.packageRoots,
          packageContents: {},
          sdkDependencies,
          sdkPeers,
        }),
        findUndeclaredSdkImports({
          consumerRoot: loaded.root,
          sdkDependencies,
        }),
        resolveInstalledSdks(items, loaded.root, bunExecutable),
      ]);
    if (topologyOutcome.status === 'rejected') throw topologyOutcome.reason;
    if (importsOutcome.status === 'rejected') throw importsOutcome.reason;
    applicationImports = importsOutcome.value;
    assertNoUndeclaredSdkImports(applicationImports);
    if (resolvedSdksOutcome.status === 'rejected') throw resolvedSdksOutcome.reason;
    const resolvedSdks = resolvedSdksOutcome.value;
    for (const { item, sdk } of resolvedSdks) {
      if (sdk.metadata.name !== item.name || sdk.metadata.version !== version)
        throw new Error(`devkit-sdk-installed-identity-mismatch: ${item.packageFile}`);
    }
    installationCount = await verifyInstalledSdkPinsAndPeers({
      consumerRoot: loaded.root,
      items,
      packageRoots: topology.packageRoots,
      resolvedSdks,
      sdkPeers,
      bunExecutable,
      frozenRoot: frozen.root,
    });
  } finally {
    await frozen.scratch.release();
  }
  return {
    status: 'passed',
    blocking: false,
    detail: `DevKit SDK bytes, dependency pins and the application's copy of its peers verified in ${installationCount} installation(s)${unjudgedImportsSuffix(loaded.root, applicationImports)}`,
  };
}

export async function inspectConsumerSdkDependencies(
  loaded: LoadedReleaseContext,
  bunExecutable = process.execPath,
): Promise<SdkDependencyCheck> {
  try {
    return await assertConsumerSdkDependencies(loaded, bunExecutable);
  } catch (cause) {
    return {
      status: 'failed',
      blocking: true,
      detail: cause instanceof Error ? cause.message : String(cause),
    };
  }
}
