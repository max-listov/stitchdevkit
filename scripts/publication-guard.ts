import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
  Sha256HexSchema,
} from 'stitchdevkit';
import { z } from 'zod';
import { DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM } from '../packages/sdk/release/src/node/update/source-github-releases.ts';
import {
  TRAFFIC_SWITCH_ARCHITECTURES,
  type TrafficSwitchArchitecture,
  trafficSwitchAssetName,
} from '../packages/sdk/release/src/traffic-switch/node-install.ts';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';
import {
  renderWorkspaceThirdPartyNotices,
  THIRD_PARTY_NOTICES_FILE,
} from './dependency-inventory.ts';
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
import { buildTrafficSwitchBinary } from './traffic-switch.ts';

/** Stable identifier of the pinned Ed25519 public release signing key. */
export const PUBLIC_RELEASE_KEY_ID = 'stitchdevkit-release-2026-ed25519';

/** Pinned Ed25519 SPKI public key matching `contrib/install.sh` and `devkit source --github-releases`. */
export const PUBLIC_RELEASE_PUBLIC_KEY_PEM = DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM;

/** Public key rotation policy published in every signed `manifest.json`. */
export const PUBLIC_RELEASE_KEY_ROTATION_POLICY =
  'Dual-signed overlap across at least one minor release before retiring a keyId; public key pins are published in README.md and signed manifest.json.';

/** The release platform each switch binary runs on. */
const TRAFFIC_SWITCH_PLATFORM: Record<
  TrafficSwitchArchitecture,
  'linux-x64' | 'linux-arm64'
> = {
  amd64: 'linux-x64',
  arm64: 'linux-arm64',
};

/** The node's traffic switch binaries a release of `version` ships, by asset name. */
export function trafficSwitchReleaseArtifacts(version: string): Array<{
  name: string;
  kind: 'node-binary';
  arch: TrafficSwitchArchitecture;
  platforms: ['linux-x64' | 'linux-arm64'];
}> {
  return TRAFFIC_SWITCH_ARCHITECTURES.map((arch) => ({
    name: trafficSwitchAssetName(version, arch),
    kind: 'node-binary',
    arch,
    platforms: [TRAFFIC_SWITCH_PLATFORM[arch]],
  }));
}

/** Public release platform matrix supported by `install.sh` and `manifest.json`. */
export const PUBLIC_RELEASE_PLATFORMS: readonly [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
] = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];

export const PUBLIC_RELEASE_MANIFEST_FILE = 'manifest.json';
export const PUBLIC_RELEASE_INSTALLER_FILE = 'install.sh';

export const PublicReleasePlatformSchema = z.enum(PUBLIC_RELEASE_PLATFORMS);

export const PublicReleaseManifestArtifactSchema = z.strictObject({
  name: z.string().min(1),
  kind: z.enum(['package-archive', 'installer', 'notices', 'node-binary']),
  sha256: Sha256HexSchema,
  bytes: z.number().int().nonnegative(),
  platforms: z.array(PublicReleasePlatformSchema).min(1),
});

export const PublicReleaseManifestSchema = z.strictObject({
  schema: z.literal('stitch-release-manifest/v1'),
  tool: z.literal('stitchdevkit'),
  version: z.string().min(1),
  tag: z.string().regex(/^v[0-9]+\.[0-9]+\.[0-9]+/),
  keyId: z.string().min(1),
  publicKeyPem: z.string().includes('BEGIN PUBLIC KEY'),
  keyRotationPolicy: z.string().min(1),
  platforms: z.array(PublicReleasePlatformSchema).min(1),
  artifacts: z.array(PublicReleaseManifestArtifactSchema).min(1),
});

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
    defaultPublicKeyPem: PUBLIC_RELEASE_PUBLIC_KEY_PEM,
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
  const packed = await runFiniteCommand({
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
  });
  requireExitZero(packed, 'bun pm pack for public release');
  const tarballName = path.basename(commandText(packed, 'stdout', { trim: true }));
  const tarballPath = path.join(releaseDir, tarballName);

  const notices = await renderWorkspaceThirdPartyNotices(repositoryRoot);
  await writeFile(path.join(releaseDir, THIRD_PARTY_NOTICES_FILE), notices.content);

  const installerPath = path.join(releaseDir, PUBLIC_RELEASE_INSTALLER_FILE);
  await copyFile(path.join(repositoryRoot, 'contrib/install.sh'), installerPath);
  await chmod(installerPath, 0o755);

  const trafficSwitch = trafficSwitchReleaseArtifacts(staged.version);
  for (const artifact of trafficSwitch) {
    const output = path.join(releaseDir, artifact.name);
    await buildTrafficSwitchBinary({
      version: staged.version,
      arch: artifact.arch,
      output,
      ...(input.goWork === undefined ? {} : { work: input.goWork }),
    });
    await chmod(output, 0o755);
  }

  const finalized = await finalizeVerifiedPublicRelease({
    releaseDir,
    rollbackDir,
    packageName: staged.name,
    version: staged.version,
    tarballName,
    manifestFile: PUBLIC_RELEASE_MANIFEST_FILE,
    installerFile: PUBLIC_RELEASE_INSTALLER_FILE,
    noticesFile: THIRD_PARTY_NOTICES_FILE,
    keyId: input.keyId ?? PUBLIC_RELEASE_KEY_ID,
    defaultPublicKeyPem: PUBLIC_RELEASE_PUBLIC_KEY_PEM,
    pinnedPublicKeyPem: input.publicKeyPem,
    keyRotationPolicy: PUBLIC_RELEASE_KEY_ROTATION_POLICY,
    platforms: PUBLIC_RELEASE_PLATFORMS,
    extraArtifacts: trafficSwitch.map(({ name, kind, platforms }) => ({
      name,
      kind,
      platforms,
    })),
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
    const listed = manifest.artifacts.find((artifact) => artifact.name === expected.name);
    if (
      listed === undefined ||
      listed.kind !== expected.kind ||
      listed.platforms.join(',') !== expected.platforms.join(',')
    )
      throw new Error(`publication-guard-missing-traffic-switch: ${expected.name}`);
  }
  return verified;
}

function parseCliFlags(
  args: readonly string[],
  flagHelp: Readonly<Record<string, string>>,
): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value && Object.hasOwn(flagHelp, value)) {
      const next = args[index + 1];
      if (!next) {
        console.error(flagHelp[value]);
        process.exit(2);
      }
      flags.set(value, path.resolve(next));
      index++;
    } else if (value && !value.startsWith('--')) {
      positional.push(value);
    } else {
      console.error(`Unknown argument: ${value}`);
      process.exit(2);
    }
  }
  return { positional, flags };
}

if (import.meta.main) {
  const [command, ...rest] = Bun.argv.slice(2);
  const repositoryRoot = path.resolve(import.meta.dir, '..');
  if (command === '--stage-npm') {
    const outputDir = path.resolve(repositoryRoot, rest[0] ?? 'dist/npm-package');
    /* A package that is published is prepared for real, whatever kept builds the environment names. */
    const staged = await stagePublicNpmPackage({
      repositoryRoot,
      outputDir,
      libraryCacheRoot: null,
    });
    console.log(
      `✓ staged public npm package ${staged.name}@${staged.version}: ${staged.packageDir}`,
    );
  } else if (command === '--assemble') {
    const { positional, flags } = parseCliFlags(rest, {
      '--sign': '--sign requires a path to an Ed25519 private key PEM file',
      '--pubkey': '--pubkey requires a path to an Ed25519 public key PEM',
      '--key-ring': '--key-ring requires a path to release-keys.json',
      '--key-ring-sig': '--key-ring-sig requires a path to release-keys.json.sig',
      '--root-pubkey': '--root-pubkey requires a path to an Ed25519 root public key PEM',
    });
    const outputRoot = path.resolve(
      repositoryRoot,
      positional[0] ?? 'dist/public-release',
    );
    const [privateKeyPem, publicKeyPem, rootPublicKeyPem] = await Promise.all([
      readOptionalFlagFile(flags, '--sign'),
      readOptionalFlagFile(flags, '--pubkey'),
      readOptionalFlagFile(flags, '--root-pubkey'),
    ]);
    const keyRingPath = flags.get('--key-ring');
    const keyRingSignaturePath = flags.get('--key-ring-sig');
    const result = await assemblePublicRelease({
      repositoryRoot,
      outputRoot,
      libraryCacheRoot: null,
      ...(privateKeyPem !== undefined ? { privateKeyPem } : {}),
      ...(publicKeyPem !== undefined ? { publicKeyPem } : {}),
      ...(keyRingPath !== undefined ? { keyRingPath } : {}),
      ...(keyRingSignaturePath !== undefined ? { keyRingSignaturePath } : {}),
      ...(rootPublicKeyPem !== undefined ? { rootPublicKeyPem } : {}),
    });
    console.log(
      `✓ assembled public release ${result.version}: ${result.releaseDir} (sha256 ${result.tarballSha256}${result.signaturePath ? ', signed' : ''})`,
    );
  } else if (command === '--verify') {
    await assertSourceManifestsPrivate(repositoryRoot);
    const { positional, flags } = parseCliFlags(rest, {
      '--pubkey': '--pubkey requires a path to an Ed25519 public key PEM',
      '--root-pubkey': '--root-pubkey requires a path to an Ed25519 root public key PEM',
    });
    if (positional.length > 1) {
      console.error(`Unknown argument: ${positional[1]}`);
      process.exit(2);
    }
    const targetDir = positional[0] ? path.resolve(repositoryRoot, positional[0]) : null;
    const [publicKeyPem, rootPublicKeyPem] = await Promise.all([
      readOptionalFlagFile(flags, '--pubkey'),
      readOptionalFlagFile(flags, '--root-pubkey'),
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
    console.log('✓ publication guard passed');
  } else {
    console.error(
      'Usage: bun scripts/publication-guard.ts (--stage-npm [dir] | --assemble [dir] | --verify [dir] [--pubkey <pub.pem> | --root-pubkey <root.pem>])',
    );
    process.exit(2);
  }
}
