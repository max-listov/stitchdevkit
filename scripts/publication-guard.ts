import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type InstallableReleaseDeclaration,
  readBunLicense,
} from 'stitchdevkit/release/installable';
import { ProductReleaseManifestSchema } from 'stitchkit/products';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { libraryBuildCacheRoot } from '../packages/sdk/src/package-library-emit-cache.ts';
import {
  product,
  RELEASE_KEY_ID,
  RELEASE_PUBLIC_KEY_PEM,
} from '../packages/sdk/src/product-entry.ts';
import { THIRD_PARTY_NOTICES_FILE } from './dependency-inventory.ts';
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
import {
  INSTALLED_SYSTEMS,
  type InstalledSystem,
  packInstalledProgram,
} from './release/installed-program.ts';
import {
  buildOrReuseTrafficSwitchBinary,
  trafficSwitchBuildInputsDigest,
  trafficSwitchReleaseArtifacts,
} from './release/traffic-switch-assets.ts';

/** Public key rotation policy, as README.md states it. */
export const PUBLIC_RELEASE_KEY_ROTATION_POLICY =
  'Dual-signed overlap across at least one minor release before retiring a keyId; public key pins are published in README.md and in stitchdevkit/product.';

export const PUBLIC_RELEASE_MANIFEST_FILE = 'manifest.json';
export const PUBLIC_RELEASE_INSTALLER_FILE = 'install.sh';

/** A DevKit release by the family contract, `stitch-release/1`. */
export const PublicReleaseManifestSchema = ProductReleaseManifestSchema.refine(
  (manifest) => manifest.tool === product.id,
  { message: `the release is not of ${product.id}` },
);

/** The license of the Bun inside the program: whoever gives Bun on has to give that on too. */
export const BUN_LICENSE_FILE = `bun-${Bun.version}-LICENSE.md`;

/** What a DevKit release holds beside its program for each system, which the seal lists itself. */
export function publicReleaseDeclaration(input: {
  version: string;
  tarballName: string;
  builtAt: string;
}): InstallableReleaseDeclaration {
  return {
    version: input.version,
    builtAt: input.builtAt,
    assets: [
      { name: input.tarballName, kind: 'package', platform: 'any', arch: 'any' },
      { name: THIRD_PARTY_NOTICES_FILE, kind: 'notices', platform: 'any', arch: 'any' },
      { name: BUN_LICENSE_FILE, kind: 'licenses', platform: 'any', arch: 'any' },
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
  /** The program for these systems alone, such as the one a test runs on. A release is for all of them. */
  systems?: readonly InstalledSystem[];
  /** The license of Bun, for an assembly without network; it comes from the repository of Bun when it is not said. */
  bunLicense?: string;
}): Promise<{
  releaseDir: string;
  rollbackDir: string;
  /** The built package the archive and the programs are made of. */
  packageDir: string;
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
  const trafficSwitch = trafficSwitchReleaseArtifacts(staged.version);
  const builtAt = await releaseBuiltAt(repositoryRoot);
  const effectiveCacheRoot =
    input.libraryCacheRoot !== undefined
      ? input.libraryCacheRoot
      : libraryBuildCacheRoot();
  const programWorkRoot = path.join(outputRoot, 'program');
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
    packInstalledProgram({
      repositoryRoot,
      packageDir: staged.packageDir,
      releaseDir,
      workRoot: programWorkRoot,
      version: staged.version,
      builtAt,
      systems: input.systems ?? INSTALLED_SYSTEMS,
      cacheRoot: effectiveCacheRoot,
    }),
    (async () =>
      writeFile(
        path.join(releaseDir, BUN_LICENSE_FILE),
        input.bunLicense ?? (await readBunLicense(Bun.version)),
      ))(),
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
  /* The release holds the programs in their archives; what they were compiled from is a quarter of a gigabyte. */
  await rm(programWorkRoot, { recursive: true, force: true });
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
      builtAt,
    }),
    partial: input.systems !== undefined,
    repository: input.repository ?? staged.repository,
    privateKeyPem: input.privateKeyPem,
    loadedRing,
    now: input.now,
    parseManifest: (raw) => PublicReleaseManifestSchema.parse(raw),
  });
  return {
    releaseDir,
    rollbackDir,
    packageDir: staged.packageDir,
    tarballPath,
    installerPath: path.join(releaseDir, PUBLIC_RELEASE_INSTALLER_FILE),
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
