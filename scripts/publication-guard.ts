import { createHash, createPublicKey, sign } from 'node:crypto';
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {
  commandText,
  isMissing,
  requireExitZero,
  runFiniteCommand,
  Sha256HexSchema,
} from 'stitchdevkit';
import { z } from 'zod';
import { DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM } from '../packages/sdk/release/src/node/update/source-github-releases.ts';
import { prepareLibraryPackage } from '../packages/sdk/src/package-library.ts';
import {
  renderWorkspaceThirdPartyNotices,
  THIRD_PARTY_NOTICES_FILE,
} from './dependency-inventory.ts';

/** Stable identifier of the pinned Ed25519 public release signing key. */
export const PUBLIC_RELEASE_KEY_ID = 'stitchdevkit-release-2026-ed25519';

/** Pinned Ed25519 SPKI public key matching `contrib/install.sh` and `devkit source --github-releases`. */
export const PUBLIC_RELEASE_PUBLIC_KEY_PEM = DEFAULT_GITHUB_RELEASE_PUBLIC_KEY_PEM;

/** Public key rotation policy published in every signed `manifest.json`. */
export const PUBLIC_RELEASE_KEY_ROTATION_POLICY =
  'Dual-signed overlap across at least one minor release before retiring a keyId; public key pins are published in README.md and signed manifest.json.';

/** Public release platform matrix supported by `install.sh` and `manifest.json`. */
export const PUBLIC_RELEASE_PLATFORMS: readonly (
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-arm64'
  | 'linux-x64'
)[] = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];

export const PUBLIC_RELEASE_MANIFEST_FILE = 'manifest.json';
export const PUBLIC_RELEASE_INSTALLER_FILE = 'install.sh';

export const PublicReleasePlatformSchema = z.enum([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
]);

export const PublicReleaseManifestArtifactSchema = z.strictObject({
  name: z.string().min(1),
  kind: z.enum(['package-archive', 'installer', 'notices']),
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

/** Canonical public metadata applied only inside the assembled `dist/npm-package/` directory. */
export const PUBLIC_PACKAGE_METADATA = {
  description:
    'Quality policy, exact-SHA release engine and shared node admission toolkit for Bun and TypeScript projects',
  license: 'MIT',
  author: 'Max Listov',
  repository: {
    type: 'git',
    url: 'https://github.com/max-listov/stitchdevkit.git',
  },
  homepage: 'https://github.com/max-listov/stitchdevkit#readme',
  bugs: {
    url: 'https://github.com/max-listov/stitchdevkit/issues',
  },
  keywords: [
    'stitchdevkit',
    'devkit',
    'quality',
    'biome',
    'release',
    'systemd',
    'bun',
    'typescript',
    'stitch',
  ],
  publishConfig: {
    access: 'public',
  },
};

const SourceManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  private: z.boolean().optional(),
});

const PublicManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  private: z.boolean().optional(),
  license: z.string().min(1),
  author: z.string().min(1),
  description: z.string().min(1),
  repository: z.object({ type: z.literal('git'), url: z.string().url() }),
  publishConfig: z.object({ access: z.literal('public') }),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

const FORBIDDEN_PUBLIC_RELEASE_PATTERNS: ReadonlyArray<{
  rule: string;
  pattern: RegExp;
}> = [
  { rule: 'rollback-artifact-in-public-release', pattern: /rollback/i },
  { rule: 'private-key-in-public-release', pattern: /\.(?:pem|key|p12)$/i },
  { rule: 'internal-origin-in-public-release', pattern: /(?:^|[-_])origin(?:[-_.]|$)/i },
  { rule: 'internal-manifest-in-public-release', pattern: /\.manifest\.json$/i },
];

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Verify all source manifests keep `private: true` so accidental `npm publish` from source fails with `EPRIVATE`. */
export async function assertSourceManifestsPrivate(
  repositoryRoot: string,
): Promise<void> {
  const root = path.resolve(repositoryRoot);
  for (const relative of ['package.json', 'packages/sdk/package.json']) {
    const manifest = SourceManifestSchema.parse(
      JSON.parse(await readFile(path.join(root, relative), 'utf8')),
    );
    if (manifest.private !== true) {
      throw new Error(
        `publication-guard-source-not-private: ${relative} must declare private: true`,
      );
    }
  }
}

/** Verify the staged publishable package manifest under `dist/` meets public publication rules. */
export async function assertPublishableManifest(
  packageDir: string,
): Promise<z.infer<typeof PublicManifestSchema>> {
  const raw = JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'));
  const manifest = PublicManifestSchema.parse(raw);
  if (manifest.private === true) {
    throw new Error('publication-guard-staged-still-private');
  }
  if (manifest.author.includes('@')) {
    throw new Error('publication-guard-author-contains-email');
  }
  for (const section of [
    manifest.dependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ]) {
    for (const [dep, spec] of Object.entries(section ?? {})) {
      if (spec.startsWith('workspace:') || spec.startsWith('file:')) {
        throw new Error(`publication-guard-non-registry-specifier: ${dep}@${spec}`);
      }
    }
  }
  return manifest;
}

/** Assemble a clean, publishable npm package directory in `outputDir` without touching source manifests. */
export async function stagePublicNpmPackage(input: {
  repositoryRoot: string;
  outputDir: string;
}): Promise<{ packageDir: string; version: string; name: string }> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const outputDir = path.resolve(input.outputDir);
  await assertSourceManifestsPrivate(repositoryRoot);

  const packageRoot = path.join(repositoryRoot, 'packages/sdk');
  const prepared = await prepareLibraryPackage(packageRoot, 'stitchdevkit');
  try {
    await rm(outputDir, { recursive: true, force: true });
    await mkdir(path.dirname(outputDir), { recursive: true });
    await cp(prepared.root, outputDir, { recursive: true });
  } finally {
    await prepared.release();
  }

  for (const file of ['LICENSE', 'llms.txt']) {
    const source = path.join(repositoryRoot, file);
    const exists = await lstat(source).then(
      (info) => info.isFile(),
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
    if (exists) await copyFile(source, path.join(outputDir, file));
  }
  const notices = await renderWorkspaceThirdPartyNotices(repositoryRoot);
  await writeFile(path.join(outputDir, THIRD_PARTY_NOTICES_FILE), notices.content);

  const stagedManifestPath = path.join(outputDir, 'package.json');
  const staged = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(await readFile(stagedManifestPath, 'utf8')));
  const { private: _private, ...withoutPrivate } = staged;
  const existingFiles = Array.isArray(withoutPrivate.files)
    ? withoutPrivate.files.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const nextFiles = [
    ...new Set([...existingFiles, 'LICENSE', 'llms.txt', THIRD_PARTY_NOTICES_FILE]),
  ];
  const publicManifest = {
    ...withoutPrivate,
    ...PUBLIC_PACKAGE_METADATA,
    files: nextFiles,
  };
  await writeFile(stagedManifestPath, `${JSON.stringify(publicManifest, null, 2)}\n`);
  const verified = await assertPublishableManifest(outputDir);
  return { packageDir: outputDir, version: verified.version, name: verified.name };
}

/**
 * Assemble public release artifacts strictly separated into `release/` (public GitHub Release assets)
 * and `rollback/` (operator-only metadata never uploaded to public releases).
 */
export async function assemblePublicRelease(input: {
  repositoryRoot: string;
  outputRoot: string;
  privateKeyPem?: string;
  keyId?: string;
}): Promise<{
  releaseDir: string;
  rollbackDir: string;
  tarballPath: string;
  tarballSha256: string;
  manifestPath: string;
  installerPath: string;
  checksumsPath: string;
  signaturePath: string | null;
  version: string;
}> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const outputRoot = path.resolve(input.outputRoot);
  const stagedDir = path.join(outputRoot, 'npm-package');
  const releaseDir = path.join(outputRoot, 'release');
  const rollbackDir = path.join(outputRoot, 'rollback');

  await rm(releaseDir, { recursive: true, force: true });
  await rm(rollbackDir, { recursive: true, force: true });
  await mkdir(releaseDir, { recursive: true });
  await mkdir(rollbackDir, { recursive: true });

  const staged = await stagePublicNpmPackage({ repositoryRoot, outputDir: stagedDir });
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
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 4 * 1024 * 1024 } },
    timeoutMs: 120_000,
  });
  requireExitZero(packed, 'bun pm pack for public release');
  const tarballName = path.basename(commandText(packed, 'stdout', { trim: true }));
  const tarballPath = path.join(releaseDir, tarballName);
  const tarballBytes = await readFile(tarballPath);
  const tarballSha256 = sha256Hex(tarballBytes);

  const notices = await renderWorkspaceThirdPartyNotices(repositoryRoot);
  const noticesPath = path.join(releaseDir, THIRD_PARTY_NOTICES_FILE);
  await writeFile(noticesPath, notices.content);
  const noticesBytes = await readFile(noticesPath);
  const noticesSha256 = sha256Hex(noticesBytes);

  const installerPath = path.join(releaseDir, PUBLIC_RELEASE_INSTALLER_FILE);
  await copyFile(path.join(repositoryRoot, 'contrib/install.sh'), installerPath);
  await chmod(installerPath, 0o755);
  const installerBytes = await readFile(installerPath);
  const installerSha256 = sha256Hex(installerBytes);

  const publicKeyPem =
    input.privateKeyPem !== undefined
      ? String(
          createPublicKey(input.privateKeyPem).export({
            type: 'spki',
            format: 'pem',
          }),
        ).trim()
      : PUBLIC_RELEASE_PUBLIC_KEY_PEM.trim();
  const manifest = PublicReleaseManifestSchema.parse({
    schema: 'stitch-release-manifest/v1',
    tool: 'stitchdevkit',
    version: staged.version,
    tag: `v${staged.version}`,
    keyId: input.keyId ?? PUBLIC_RELEASE_KEY_ID,
    publicKeyPem,
    keyRotationPolicy: PUBLIC_RELEASE_KEY_ROTATION_POLICY,
    platforms: [...PUBLIC_RELEASE_PLATFORMS],
    artifacts: [
      {
        name: tarballName,
        kind: 'package-archive',
        sha256: tarballSha256,
        bytes: tarballBytes.length,
        platforms: [...PUBLIC_RELEASE_PLATFORMS],
      },
      {
        name: PUBLIC_RELEASE_INSTALLER_FILE,
        kind: 'installer',
        sha256: installerSha256,
        bytes: installerBytes.length,
        platforms: [...PUBLIC_RELEASE_PLATFORMS],
      },
      {
        name: THIRD_PARTY_NOTICES_FILE,
        kind: 'notices',
        sha256: noticesSha256,
        bytes: noticesBytes.length,
        platforms: [...PUBLIC_RELEASE_PLATFORMS],
      },
    ],
  });
  const manifestPath = path.join(releaseDir, PUBLIC_RELEASE_MANIFEST_FILE);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const hashedAssets = [
    tarballName,
    PUBLIC_RELEASE_INSTALLER_FILE,
    PUBLIC_RELEASE_MANIFEST_FILE,
    THIRD_PARTY_NOTICES_FILE,
  ].sort();
  const checksumLines = await Promise.all(
    hashedAssets.map(async (asset) => {
      const digest = sha256Hex(await readFile(path.join(releaseDir, asset)));
      return `${digest}  ${asset}`;
    }),
  );
  const checksumsText = `${checksumLines.join('\n')}\n`;
  const checksumsPath = path.join(releaseDir, 'SHA256SUMS');
  await writeFile(checksumsPath, checksumsText);

  let signaturePath: string | null = null;
  if (input.privateKeyPem !== undefined) {
    const signature = sign(null, Buffer.from(checksumsText, 'utf8'), input.privateKeyPem);
    signaturePath = path.join(releaseDir, 'SHA256SUMS.sig');
    await writeFile(signaturePath, signature);
  }

  /* Operator-only rollback pointer lives strictly in rollback/, never inside release/. */
  await writeFile(
    path.join(rollbackDir, 'rollback-note.json'),
    `${JSON.stringify(
      {
        schema: 'public-release-rollback-note/v1',
        package: staged.name,
        version: staged.version,
        tarball: tarballName,
        tarballSha256,
      },
      null,
      2,
    )}\n`,
  );

  await verifyPublicReleaseDirectory({
    releaseDir,
    expectSignature: signaturePath !== null,
  });
  return {
    releaseDir,
    rollbackDir,
    tarballPath,
    tarballSha256,
    manifestPath,
    installerPath,
    checksumsPath,
    signaturePath,
    version: staged.version,
  };
}

/** Verify `releaseDir` contains only expected public release assets with valid SHA256SUMS and no rollback/internal files. */
export async function verifyPublicReleaseDirectory(input: {
  releaseDir: string;
  expectSignature?: boolean;
}): Promise<{ assets: string[] }> {
  const releaseDir = path.resolve(input.releaseDir);
  const entries = (await readdir(releaseDir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`publication-guard-non-file-in-release: ${entry.name}`);
    }
    for (const check of FORBIDDEN_PUBLIC_RELEASE_PATTERNS) {
      if (check.pattern.test(entry.name)) {
        throw new Error(`publication-guard-${check.rule}: ${entry.name}`);
      }
    }
    files.push(entry.name);
  }

  if (!files.includes('SHA256SUMS')) {
    throw new Error('publication-guard-missing-sha256sums');
  }
  if (!files.includes(PUBLIC_RELEASE_MANIFEST_FILE)) {
    throw new Error(`publication-guard-missing-${PUBLIC_RELEASE_MANIFEST_FILE}`);
  }
  if (!files.includes(PUBLIC_RELEASE_INSTALLER_FILE)) {
    throw new Error(`publication-guard-missing-${PUBLIC_RELEASE_INSTALLER_FILE}`);
  }
  if (!files.includes(THIRD_PARTY_NOTICES_FILE)) {
    throw new Error(`publication-guard-missing-${THIRD_PARTY_NOTICES_FILE}`);
  }
  if (input.expectSignature && !files.includes('SHA256SUMS.sig')) {
    throw new Error('publication-guard-missing-signature');
  }

  const manifest = PublicReleaseManifestSchema.parse(
    JSON.parse(
      await readFile(path.join(releaseDir, PUBLIC_RELEASE_MANIFEST_FILE), 'utf8'),
    ),
  );
  for (const artifact of manifest.artifacts) {
    if (!files.includes(artifact.name)) {
      throw new Error(`publication-guard-manifest-missing-artifact: ${artifact.name}`);
    }
    const bytes = await readFile(path.join(releaseDir, artifact.name));
    if (bytes.length !== artifact.bytes) {
      throw new Error(`publication-guard-manifest-size-mismatch: ${artifact.name}`);
    }
    if (sha256Hex(bytes) !== artifact.sha256) {
      throw new Error(`publication-guard-manifest-digest-mismatch: ${artifact.name}`);
    }
  }

  const checksums = (await readFile(path.join(releaseDir, 'SHA256SUMS'), 'utf8'))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const listed = new Set<string>();
  for (const line of checksums) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!match) throw new Error(`publication-guard-malformed-checksum: ${line}`);
    const [, expectedDigest = '', filename = ''] = match;
    if (filename.includes('/') || filename.includes('..')) {
      throw new Error(`publication-guard-unsafe-checksum-path: ${filename}`);
    }
    const actualDigest = sha256Hex(await readFile(path.join(releaseDir, filename)));
    if (actualDigest !== expectedDigest) {
      throw new Error(`publication-guard-checksum-mismatch: ${filename}`);
    }
    listed.add(filename);
  }

  const allowedUnlisted = new Set(['SHA256SUMS', 'SHA256SUMS.sig']);
  for (const file of files) {
    if (!listed.has(file) && !allowedUnlisted.has(file)) {
      throw new Error(`publication-guard-unlisted-release-asset: ${file}`);
    }
  }
  return { assets: files };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const repositoryRoot = path.resolve(import.meta.dir, '..');
  const command = args[0];
  if (command === '--stage-npm') {
    const outputDir = path.resolve(repositoryRoot, args[1] ?? 'dist/npm-package');
    const staged = await stagePublicNpmPackage({ repositoryRoot, outputDir });
    console.log(
      `✓ staged public npm package ${staged.name}@${staged.version}: ${staged.packageDir}`,
    );
  } else if (command === '--assemble') {
    let outputArg = 'dist/public-release';
    let signKeyPath: string | null = null;
    for (let index = 1; index < args.length; index++) {
      const value = args[index];
      if (value === '--sign') {
        const next = args[index + 1];
        if (!next) {
          console.error('--sign requires a path to an Ed25519 private key PEM file');
          process.exit(2);
        }
        signKeyPath = path.resolve(next);
        index++;
      } else if (value && !value.startsWith('--')) {
        outputArg = value;
      } else {
        console.error(`Unknown argument: ${value}`);
        process.exit(2);
      }
    }
    const outputRoot = path.resolve(repositoryRoot, outputArg);
    const privateKeyPem =
      signKeyPath !== null ? await readFile(signKeyPath, 'utf8') : undefined;
    const result = await assemblePublicRelease({
      repositoryRoot,
      outputRoot,
      ...(privateKeyPem !== undefined ? { privateKeyPem } : {}),
    });
    console.log(
      `✓ assembled public release ${result.version}: ${result.releaseDir} (sha256 ${result.tarballSha256}${result.signaturePath ? ', signed' : ''})`,
    );
  } else if (command === '--verify') {
    await assertSourceManifestsPrivate(repositoryRoot);
    const targetDir = args[1] ? path.resolve(repositoryRoot, args[1]) : null;
    if (targetDir !== null) {
      const hasPackageJson = await lstat(path.join(targetDir, 'package.json')).then(
        (info) => info.isFile(),
        (error: unknown) => {
          if (isMissing(error)) return false;
          throw error;
        },
      );
      if (hasPackageJson) await assertPublishableManifest(targetDir);
      else await verifyPublicReleaseDirectory({ releaseDir: targetDir });
    }
    console.log('✓ publication guard passed');
  } else {
    console.error(
      'Usage: bun scripts/publication-guard.ts (--stage-npm [dir] | --assemble [dir] | --verify [dir])',
    );
    process.exit(2);
  }
}
