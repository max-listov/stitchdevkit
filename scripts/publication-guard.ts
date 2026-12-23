import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandText, requireExitZero, runFiniteCommand } from 'stitchdevkit';
import type { InstallableReleaseDeclaration } from 'stitchdevkit/release/installable';
import { BUN_PRODUCT_ID, ProductReleaseManifestSchema } from 'stitchkit/products';
import { z } from 'zod';
import {
  TRAFFIC_SWITCH_ARCHITECTURES,
  type TrafficSwitchArchitecture,
  trafficSwitchAssetName,
} from '../packages/sdk/release/src/traffic-switch/node-install.ts';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';
import { libraryBuildCacheRoot } from '../packages/sdk/src/package-library-emit-cache.ts';
import { libraryTreeDigests } from '../packages/sdk/src/package-library-files.ts';
import { buildOnceUnderHold, publishByRename } from '../packages/sdk/src/process-hold.ts';
import {
  product,
  RELEASE_KEY_ID,
  RELEASE_PUBLIC_KEY_PEM,
} from '../packages/sdk/src/product-entry.ts';
import { THIRD_PARTY_NOTICES_FILE } from './dependency-inventory.ts';
import { GO_TOOLCHAIN, goHostPlatform } from './go-toolchain.ts';
import {
  assertPublishableManifest,
  assertSourceManifestsPrivate,
  isRegularFile,
  PUBLIC_PACKAGE_METADATA,
  stagePublicNpmPackage,
} from './public-npm-package.ts';
import { prepareReleaseSigningAuthority } from './publication-release-key-authority.ts';
import {
  finalizeVerifiedPublicRelease,
  githubRepositoryFromUrl,
  verifyReleaseDirectoryAssets,
} from './publication-release-verification.ts';
import { buildTrafficSwitchBinary, TRAFFIC_SWITCH_SOURCE } from './traffic-switch.ts';

/** Public key rotation policy, as README.md states it. */
export const PUBLIC_RELEASE_KEY_ROTATION_POLICY =
  'Dual-signed overlap across at least one minor release before retiring a keyId; public key pins are published in README.md and in stitchdevkit/product.';

/** The machine each switch binary runs on, in the words of a release manifest. */
const TRAFFIC_SWITCH_CPU: Record<TrafficSwitchArchitecture, 'x64' | 'arm64'> = {
  amd64: 'x64',
  arm64: 'arm64',
};

/** The node's traffic switch binaries a release of `version` ships, by asset name. */
export function trafficSwitchReleaseArtifacts(version: string): Array<{
  name: string;
  kind: 'node-binary';
  arch: TrafficSwitchArchitecture;
  platform: 'linux';
  cpu: 'x64' | 'arm64';
}> {
  return TRAFFIC_SWITCH_ARCHITECTURES.map((arch) => ({
    name: trafficSwitchAssetName(version, arch),
    kind: 'node-binary',
    arch,
    platform: 'linux',
    cpu: TRAFFIC_SWITCH_CPU[arch],
  }));
}

export const PUBLIC_RELEASE_MANIFEST_FILE = 'manifest.json';
export const PUBLIC_RELEASE_INSTALLER_FILE = 'install.sh';

/** A DevKit release by the family contract, `stitch-release/1`. */
export const PublicReleaseManifestSchema = ProductReleaseManifestSchema.refine(
  (manifest) => manifest.tool === product.id,
  { message: `the release is not of ${product.id}` },
);

const PackageManagerSchema = z
  .object({ packageManager: z.templateLiteral(['bun@', z.string()]) })
  .transform(({ packageManager }) => packageManager.slice('bun@'.length));

/** What DevKit says about its release; its files are hashed where they lie. */
export function publicReleaseDeclaration(input: {
  version: string;
  tarballName: string;
  builtAt: string;
  /** The lowest Bun the package runs on, the one it is built and tested with. */
  bunVersion: string;
}): InstallableReleaseDeclaration {
  return {
    version: input.version,
    builtAt: input.builtAt,
    requires: [{ tool: BUN_PRODUCT_ID, version: input.bunVersion }],
    assets: [
      { name: input.tarballName, kind: 'package', platform: 'any', arch: 'any' },
      { name: THIRD_PARTY_NOTICES_FILE, kind: 'notices', platform: 'any', arch: 'any' },
      ...trafficSwitchReleaseArtifacts(input.version).map(
        ({ name, kind, platform, cpu }) => ({
          name,
          kind,
          platform,
          arch: cpu,
        }),
      ),
    ],
  };
}

/** The moment of the commit a release is built from: two builds of one commit are one release. */
async function releaseBuiltAt(repositoryRoot: string): Promise<string> {
  const answered = await runFiniteCommand({
    argv: ['git', 'log', '-1', '--format=%cI'],
    cwd: repositoryRoot,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4096 } },
    timeoutMs: 30_000,
  });
  requireExitZero(answered, 'git log for the build time of the release');
  return commandText(answered, 'stdout', { trim: true });
}

/** Canonical `<owner>/<repo>` slug derived from the package publication repository URL. */
export const PUBLIC_RELEASE_REPOSITORY = githubRepositoryFromUrl(
  PUBLIC_PACKAGE_METADATA.repository.url,
);

async function readOptionalFlagFile(
  flags: ReadonlyMap<string, string>,
  flag: string,
): Promise<string | undefined> {
  const filePath = flags.get(flag);
  return filePath !== undefined ? await readFile(filePath, 'utf8') : undefined;
}

const TRAFFIC_SWITCH_CACHE_HOLD_LIMIT_MS = 10 * 60_000;

/** Content digest of the Go traffic-switch sources, builder script and pinned toolchains. */
async function trafficSwitchBuildInputsDigest(): Promise<string> {
  const [digests, builderScript] = await Promise.all([
    libraryTreeDigests(TRAFFIC_SWITCH_SOURCE),
    readFile(path.join(import.meta.dir, 'traffic-switch.ts')),
  ]);
  const platform = goHostPlatform();
  const hash = createHash('sha256');
  const part = (label: string, value: string | Uint8Array) => {
    hash.update(`${label}\0`);
    hash.update(value);
    hash.update('\0');
  };
  part('go-version', GO_TOOLCHAIN.version);
  part('go-archive', GO_TOOLCHAIN.archives[platform]);
  part('go-host', platform);
  part('bun-version', Bun.version);
  part('builder', builderScript);
  for (const [file, digest] of [...digests].sort(([a], [b]) => a.localeCompare(b))) {
    part(`go:${file}`, digest);
  }
  return hash.digest('hex');
}

async function buildOrReuseTrafficSwitchBinary(input: {
  cacheRoot: string | null;
  inputsDigest: string | null;
  version: string;
  arch: TrafficSwitchArchitecture;
  output: string;
  goWork?: string;
}): Promise<void> {
  if (input.cacheRoot === null || input.inputsDigest === null) {
    await buildTrafficSwitchBinary({
      version: input.version,
      arch: input.arch,
      output: input.output,
      ...(input.goWork === undefined ? {} : { work: input.goWork }),
    });
    await chmod(input.output, 0o755);
    return;
  }
  const key = createHash('sha256')
    .update([input.inputsDigest, input.version, input.arch].join('\0'))
    .digest('hex')
    .slice(0, 24);
  const cacheDir = path.join(input.cacheRoot, 'traffic-switch');
  await mkdir(cacheDir, { recursive: true });
  const cached = path.join(cacheDir, `devkit-switch-${key}`);
  const hold = `${cached}.hold`;
  await buildOnceUnderHold({
    hold,
    reuse: async () => {
      if (!(await isRegularFile(cached))) return false;
      await copyFile(cached, input.output);
      return true;
    },
    build: async () => {
      const staging = `${cached}.preparing-${process.pid}-${randomUUID()}`;
      try {
        await buildTrafficSwitchBinary({
          version: input.version,
          arch: input.arch,
          output: staging,
          ...(input.goWork === undefined ? {} : { work: input.goWork }),
        });
        await chmod(staging, 0o755);
        await publishByRename(staging, cached);
      } catch (error) {
        await rm(staging, { force: true });
        throw error;
      }
      await copyFile(cached, input.output);
    },
    holdLimitMs: TRAFFIC_SWITCH_CACHE_HOLD_LIMIT_MS,
    expired: (holder) =>
      new Error(
        `traffic-switch-cache-hold-expired: ${hold} is held by ${holder ?? 'a process that named no pid'}`,
      ),
  });
  await chmod(input.output, 0o755);
}

/**
 * Assemble public release artifacts strictly separated into `release/` (public GitHub Release assets)
 * and `rollback/` (operator-only metadata never uploaded to public releases). `libraryCacheRoot` null
 * prepares and compiles the library for real, whatever kept builds the environment names: a check
 * that two assemblies agree passes it, so it compares two builds rather than one and its copy.
 */
export async function assemblePublicRelease(input: {
  repositoryRoot: string;
  outputRoot: string;
  libraryCacheRoot?: string | null;
  privateKeyPem?: string;
  publicKeyPem?: string;
  keyId?: string;
  keyRingPath?: string;
  keyRingSignaturePath?: string;
  rootPublicKeyPem?: string;
  repository?: string;
  now?: Date;
  /** Where the switch's Go build cache lives; the run's shared Go cache when absent. */
  goWork?: string;
}): Promise<{
  releaseDir: string;
  rollbackDir: string;
  tarballPath: string;
  tarballSha256: string;
  manifestPath: string;
  installerPath: string;
  checksumsPath: string;
  signaturePath: string | null;
  keyRingPath: string | null;
  keyRingSignaturePath: string | null;
  version: string;
}> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const outputRoot = path.resolve(input.outputRoot);
  const loadedRing = await prepareReleaseSigningAuthority({
    repository: input.repository ?? PUBLIC_RELEASE_REPOSITORY,
    defaultPublicKeyPem: RELEASE_PUBLIC_KEY_PEM,
    privateKeyPem: input.privateKeyPem,
    pinnedPublicKeyPem: input.publicKeyPem,
    keyRingPath: input.keyRingPath,
    keyRingSignaturePath: input.keyRingSignaturePath,
    rootPublicKeyPem: input.rootPublicKeyPem,
    now: input.now,
  });

  const stagedDir = path.join(outputRoot, 'npm-package');
  const releaseDir = path.join(outputRoot, 'release');
  const rollbackDir = path.join(outputRoot, 'rollback');
  await Promise.all([
    rm(releaseDir, { recursive: true, force: true }),
    rm(rollbackDir, { recursive: true, force: true }),
  ]);
  await Promise.all([
    mkdir(releaseDir, { recursive: true }),
    mkdir(rollbackDir, { recursive: true }),
  ]);

  const staged = await stagePublicNpmPackage({
    repositoryRoot,
    outputDir: stagedDir,
    ...(input.libraryCacheRoot === undefined
      ? {}
      : { libraryCacheRoot: input.libraryCacheRoot }),
  });
  const installerPath = path.join(releaseDir, PUBLIC_RELEASE_INSTALLER_FILE);
  const trafficSwitch = trafficSwitchReleaseArtifacts(staged.version);
  const effectiveCacheRoot =
    input.libraryCacheRoot !== undefined
      ? input.libraryCacheRoot
      : libraryBuildCacheRoot();
  const switchInputsDigest =
    effectiveCacheRoot === null ? null : await trafficSwitchBuildInputsDigest();
  const [packed] = await Promise.all([
    runFiniteCommand({
      argv: [
        'bun',
        'pm',
        'pack',
        '--destination',
        releaseDir,
        '--ignore-scripts',
        '--gzip-level',
        '6',
        '--quiet',
      ],
      cwd: staged.packageDir,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 4 * 1024 * 1024 } },
      timeoutMs: 120_000,
    }),
    writeFile(path.join(releaseDir, THIRD_PARTY_NOTICES_FILE), staged.noticesContent),
    copyFile(path.join(repositoryRoot, 'contrib/install.sh'), installerPath).then(() =>
      chmod(installerPath, 0o755),
    ),
    ...trafficSwitch.map((artifact) =>
      buildOrReuseTrafficSwitchBinary({
        cacheRoot: effectiveCacheRoot,
        inputsDigest: switchInputsDigest,
        version: staged.version,
        arch: artifact.arch,
        output: path.join(releaseDir, artifact.name),
        ...(input.goWork === undefined ? {} : { goWork: input.goWork }),
      }),
    ),
  ]);
  requireExitZero(packed, 'bun pm pack for public release');
  const tarballName = path.basename(commandText(packed, 'stdout', { trim: true }));
  const tarballPath = path.join(releaseDir, tarballName);

  const finalized = await finalizeVerifiedPublicRelease({
    releaseDir,
    rollbackDir,
    packageName: staged.name,
    version: staged.version,
    tarballName,
    manifestFile: PUBLIC_RELEASE_MANIFEST_FILE,
    installerFile: PUBLIC_RELEASE_INSTALLER_FILE,
    noticesFile: THIRD_PARTY_NOTICES_FILE,
    keyId: input.keyId ?? RELEASE_KEY_ID,
    defaultPublicKeyPem: RELEASE_PUBLIC_KEY_PEM,
    pinnedPublicKeyPem: input.publicKeyPem,
    declaration: publicReleaseDeclaration({
      version: staged.version,
      tarballName,
      builtAt: await releaseBuiltAt(repositoryRoot),
      bunVersion: PackageManagerSchema.parse(
        JSON.parse(await readFile(path.join(repositoryRoot, 'package.json'), 'utf8')),
      ),
    }),
    repository: input.repository ?? staged.repository,
    privateKeyPem: input.privateKeyPem,
    loadedRing,
    now: input.now,
    parseManifest: (raw) => PublicReleaseManifestSchema.parse(raw),
  });
  return {
    releaseDir,
    rollbackDir,
    tarballPath,
    installerPath,
    version: staged.version,
    ...finalized,
  };
}

/** Verify `releaseDir` contains only expected public release assets with valid SHA256SUMS, signature, signed key ring and no rollback/internal files. */
export async function verifyPublicReleaseDirectory(input: {
  releaseDir: string;
  expectSignature?: boolean;
  publicKeyPem?: string;
  rootPublicKeyPem?: string;
  repository?: string;
  now?: Date;
}): Promise<{ assets: string[] }> {
  const verified = await verifyReleaseDirectoryAssets({
    releaseDir: input.releaseDir,
    expectSignature: input.expectSignature,
    repository: input.repository ?? PUBLIC_RELEASE_REPOSITORY,
    pinnedPublicKeyPem: input.publicKeyPem,
    rootPublicKeyPem: input.rootPublicKeyPem,
    now: input.now,
    manifestFile: PUBLIC_RELEASE_MANIFEST_FILE,
    installerFile: PUBLIC_RELEASE_INSTALLER_FILE,
    noticesFile: THIRD_PARTY_NOTICES_FILE,
    parseManifest: (raw) => PublicReleaseManifestSchema.parse(raw),
  });
  /* Every listed asset was checked above; this asks that the switch binaries are among them. */
  const manifest = PublicReleaseManifestSchema.parse(
    JSON.parse(
      await readFile(path.join(input.releaseDir, PUBLIC_RELEASE_MANIFEST_FILE), 'utf8'),
    ),
  );
  for (const expected of trafficSwitchReleaseArtifacts(manifest.version)) {
    const listed = manifest.assets.find((asset) => asset.name === expected.name);
    if (
      listed === undefined ||
      listed.kind !== expected.kind ||
      listed.platform !== expected.platform ||
      listed.arch !== expected.cpu
    )
      throw new Error(`publication-guard-missing-traffic-switch: ${expected.name}`);
  }
  return verified;
}

function parseCliFlags(
  args: readonly string[],
  flagHelp: Readonly<Record<string, string>>,
):
  | { ok: true; positional: string[]; flags: Map<string, string> }
  | { ok: false; error: string } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value && Object.hasOwn(flagHelp, value)) {
      const next = args[index + 1];
      if (!next)
        return { ok: false, error: flagHelp[value] ?? `Missing value for ${value}` };
      flags.set(value, path.resolve(next));
      index++;
    } else if (value && !value.startsWith('--')) {
      positional.push(value);
    } else {
      return { ok: false, error: `Unknown argument: ${value}` };
    }
  }
  return { ok: true, positional, flags };
}

/** Run the publication-guard CLI in-process; returns 0 on success or 2 on usage/flag refusal. */
export async function runPublicationGuardCli(
  args: readonly string[],
  options: {
    repositoryRoot?: string;
    libraryCacheRoot?: string | null;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    stageNpm?: typeof stagePublicNpmPackage;
    assemble?: typeof assemblePublicRelease;
  } = {},
): Promise<number> {
  const [command, ...rest] = args;
  const repositoryRoot = path.resolve(
    options.repositoryRoot ?? path.resolve(import.meta.dir, '..'),
  );
  const stdout = options.stdout ?? ((line: string) => console.log(line));
  const stderr = options.stderr ?? ((line: string) => console.error(line));
  const stageNpm = options.stageNpm ?? stagePublicNpmPackage;
  const assemble = options.assemble ?? assemblePublicRelease;
  const cacheOption =
    options.libraryCacheRoot === undefined
      ? {}
      : { libraryCacheRoot: options.libraryCacheRoot };

  if (command === '--stage-npm') {
    const outputDir = path.resolve(repositoryRoot, rest[0] ?? 'dist/npm-package');
    const staged = await stageNpm({
      repositoryRoot,
      outputDir,
      ...cacheOption,
    });
    stdout(
      `✓ staged public npm package ${staged.name}@${staged.version}: ${staged.packageDir}`,
    );
    return 0;
  }
  if (command === '--assemble') {
    const parsed = parseCliFlags(rest, {
      '--sign': '--sign requires a path to an Ed25519 private key PEM file',
      '--pubkey': '--pubkey requires a path to an Ed25519 public key PEM',
      '--key-ring': '--key-ring requires a path to release-keys.json',
      '--key-ring-sig': '--key-ring-sig requires a path to release-keys.json.sig',
      '--root-pubkey': '--root-pubkey requires a path to an Ed25519 root public key PEM',
    });
    if (!parsed.ok) {
      stderr(parsed.error);
      return 2;
    }
    const outputRoot = path.resolve(
      repositoryRoot,
      parsed.positional[0] ?? 'dist/public-release',
    );
    const [privateKeyPem, publicKeyPem, rootPublicKeyPem] = await Promise.all([
      readOptionalFlagFile(parsed.flags, '--sign'),
      readOptionalFlagFile(parsed.flags, '--pubkey'),
      readOptionalFlagFile(parsed.flags, '--root-pubkey'),
    ]);
    const keyRingPath = parsed.flags.get('--key-ring');
    const keyRingSignaturePath = parsed.flags.get('--key-ring-sig');
    const result = await assemble({
      repositoryRoot,
      outputRoot,
      ...cacheOption,
      ...(privateKeyPem !== undefined ? { privateKeyPem } : {}),
      ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
      ...(keyRingPath !== undefined ? { keyRingPath } : {}),
      ...(keyRingSignaturePath !== undefined ? { keyRingSignaturePath } : {}),
      ...(rootPublicKeyPem !== undefined ? { rootPublicKeyPem } : {}),
    });
    stdout(
      `✓ assembled public release ${result.version}: ${result.releaseDir} (sha256 ${result.tarballSha256}${result.signaturePath ? ', signed' : ''})`,
    );
    return 0;
  }
  if (command === '--verify') {
    await assertSourceManifestsPrivate(repositoryRoot);
    const parsed = parseCliFlags(rest, {
      '--pubkey': '--pubkey requires a path to an Ed25519 public key PEM',
      '--root-pubkey': '--root-pubkey requires a path to an Ed25519 root public key PEM',
    });
    if (!parsed.ok) {
      stderr(parsed.error);
      return 2;
    }
    if (parsed.positional.length > 1) {
      stderr(`Unknown argument: ${parsed.positional[1]}`);
      return 2;
    }
    const targetDir = parsed.positional[0]
      ? path.resolve(repositoryRoot, parsed.positional[0])
      : null;
    const [publicKeyPem, rootPublicKeyPem] = await Promise.all([
      readOptionalFlagFile(parsed.flags, '--pubkey'),
      readOptionalFlagFile(parsed.flags, '--root-pubkey'),
    ]);
    if (
      targetDir === null ||
      (await isRegularFile(path.join(targetDir, 'package.json')))
    ) {
      if (rootPublicKeyPem !== undefined) {
        throw new Error(
          'publication-guard-unexpected-root-public-key: --root-pubkey applies only to a public release directory',
        );
      }
      if (publicKeyPem !== undefined) {
        throw new Error(
          'publication-guard-unexpected-public-key: --pubkey applies only to a public release directory',
        );
      }
      if (targetDir !== null) await assertPublishableManifest(targetDir);
    } else {
      await verifyPublicReleaseDirectory({
        releaseDir: targetDir,
        ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
        ...(rootPublicKeyPem !== undefined ? { rootPublicKeyPem } : {}),
      });
    }
    stdout('✓ publication guard passed');
    return 0;
  }
  stderr(
    'Usage: bun scripts/publication-guard.ts (--stage-npm [dir] | --assemble [dir] | --verify [dir] [--pubkey <pub.pem> | --root-pubkey <root.pem>])',
  );
  return 2;
}

if (import.meta.main) {
  const exitCode = await runPublicationGuardCli(Bun.argv.slice(2), {
    repositoryRoot: path.resolve(import.meta.dir, '..'),
    /* A package that is published is prepared for real, whatever kept builds the environment names. */
    stageNpm: (input) => stagePublicNpmPackage({ ...input, libraryCacheRoot: null }),
    assemble: (input) => assemblePublicRelease({ ...input, libraryCacheRoot: null }),
  });
  if (exitCode !== 0) process.exit(exitCode);
}
