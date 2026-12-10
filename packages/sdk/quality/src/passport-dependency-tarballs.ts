import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  readBoundedRegularFile,
  readBoundedRegularFileOrNull,
} from '../../src/bounded-file.ts';
import { workspaceManifestFiles } from '../../src/consumer-install-roots.ts';
import { projectInstallRoots } from '../../src/deps/install-boundaries.ts';
import { parseEd25519PublicKeyPem } from '../../src/ed25519-public-key.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../src/json-text.ts';
import type {
  DependenciesPolicy,
  DependencyTarballKey,
  SignedTarballDependency,
} from './passport-rules-schema.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

const MAX_MANIFEST_BYTES = 1_048_576;
const MAX_PUBLIC_KEY_BYTES = 64 * 1024;

const ManifestUpgradeableSectionsSchema = z.looseObject({
  dependencies: z.record(z.string(), z.unknown()).optional(),
  devDependencies: z.record(z.string(), z.unknown()).optional(),
  optionalDependencies: z.record(z.string(), z.unknown()).optional(),
});

export type PassportDependencyTarballViolationCode =
  | 'missing-root-manifest'
  | 'invalid-manifest'
  | 'tarball-package-not-declared'
  | 'public-key-path-escapes-root'
  | 'missing-public-key-file'
  | 'invalid-public-key-file'
  | 'invalid-public-key';

export interface PassportDependencyTarballViolation {
  readonly code: PassportDependencyTarballViolationCode;
  readonly path: string;
  readonly key: DependencyTarballKey;
  readonly message: string;
}

function isInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function extractFileDependencyPackages(rawText: string): Set<string> | null {
  const parsed = ManifestUpgradeableSectionsSchema.safeParse(parseJsonOrNull(rawText));
  if (!parsed.success) return null;
  const declared = new Set<string>();
  for (const section of [
    parsed.data.dependencies,
    parsed.data.devDependencies,
    parsed.data.optionalDependencies,
  ]) {
    if (section === undefined) continue;
    for (const [name, spec] of Object.entries(section)) {
      if (typeof spec === 'string' && spec.trim().startsWith('file:')) {
        declared.add(name);
      }
    }
  }
  return declared;
}

interface RepositoryFileDependencies {
  readonly status: 'ok' | 'missing-root' | 'invalid-root';
  readonly packages: ReadonlySet<string>;
}

async function loadRepositoryFileDependencies(
  resolvedRoot: string,
): Promise<RepositoryFileDependencies> {
  const rootManifestPath = path.join(resolvedRoot, 'package.json');
  const rootStat = await lstatOrNull(rootManifestPath);
  if (rootStat === null) {
    return { status: 'missing-root', packages: new Set() };
  }
  if (!rootStat.isFile()) {
    return { status: 'invalid-root', packages: new Set() };
  }
  const rootText = await readBoundedRegularFile(rootManifestPath, MAX_MANIFEST_BYTES);
  const rootPackages = extractFileDependencyPackages(rootText);
  if (rootPackages === null) {
    return { status: 'invalid-root', packages: new Set() };
  }
  const allPackages = new Set(rootPackages);
  const manifestPaths = new Set<string>();
  for (const installRoot of await projectInstallRoots(resolvedRoot)) {
    manifestPaths.add(path.join(installRoot, 'package.json'));
    for (const memberFile of await workspaceManifestFiles(installRoot)) {
      manifestPaths.add(memberFile);
    }
  }
  manifestPaths.delete(rootManifestPath);
  for (const manifestPath of manifestPaths) {
    const manifestStat = await lstatOrNull(manifestPath);
    if (manifestStat === null || !manifestStat.isFile()) continue;
    const manifestText = await readBoundedRegularFileOrNull(
      manifestPath,
      MAX_MANIFEST_BYTES,
    );
    if (manifestText === null) continue;
    const manifestPackages = extractFileDependencyPackages(manifestText);
    if (manifestPackages === null) continue;
    for (const name of manifestPackages) {
      allPackages.add(name);
    }
  }
  return { status: 'ok', packages: allPackages };
}

async function validateTarballPublicKey(input: {
  readonly resolvedRoot: string;
  readonly realRoot: string;
  readonly key: DependencyTarballKey;
  readonly entry: SignedTarballDependency;
}): Promise<PassportDependencyTarballViolation | null> {
  const { resolvedRoot, realRoot, key, entry } = input;
  let pem: string;
  let reportedPath: string;
  if (entry.publicKeyFile !== undefined) {
    reportedPath = entry.publicKeyFile;
    const keyPath = path.resolve(resolvedRoot, entry.publicKeyFile);
    if (!isInsideRoot(keyPath, resolvedRoot) || keyPath === resolvedRoot) {
      return {
        code: 'public-key-path-escapes-root',
        path: entry.publicKeyFile,
        key,
        message: `rules.dependencies.tarballs["${key}"].publicKeyFile "${entry.publicKeyFile}" escapes repository root`,
      };
    }
    const keyStat = await lstatOrNull(keyPath);
    if (keyStat === null) {
      return {
        code: 'missing-public-key-file',
        path: entry.publicKeyFile,
        key,
        message: `rules.dependencies.tarballs["${key}"].publicKeyFile "${entry.publicKeyFile}" does not exist`,
      };
    }
    if (keyStat.isSymbolicLink() || !keyStat.isFile()) {
      return {
        code: 'invalid-public-key-file',
        path: entry.publicKeyFile,
        key,
        message: `rules.dependencies.tarballs["${key}"].publicKeyFile "${entry.publicKeyFile}" must be a regular file, not a symlink or directory`,
      };
    }
    const realKeyPath = await orNullWhenAbsent(() => realpath(keyPath));
    if (
      realKeyPath === null ||
      !isInsideRoot(realKeyPath, realRoot) ||
      realKeyPath === realRoot
    ) {
      return {
        code: 'public-key-path-escapes-root',
        path: entry.publicKeyFile,
        key,
        message: `rules.dependencies.tarballs["${key}"].publicKeyFile "${entry.publicKeyFile}" resolves outside repository root`,
      };
    }
    try {
      pem = await readBoundedRegularFile(realKeyPath, MAX_PUBLIC_KEY_BYTES);
    } catch (error) {
      return {
        code: 'invalid-public-key-file',
        path: entry.publicKeyFile,
        key,
        message: `rules.dependencies.tarballs["${key}"].publicKeyFile "${entry.publicKeyFile}" cannot be read (${error instanceof Error ? error.message : String(error)})`,
      };
    }
  } else {
    reportedPath = PASSPORT_FILE;
    pem = entry.publicKeyPem ?? '';
  }

  try {
    parseEd25519PublicKeyPem(pem);
  } catch {
    return {
      code: 'invalid-public-key',
      path: reportedPath,
      key,
      message: `rules.dependencies.tarballs["${key}"] does not carry a valid Ed25519 SPKI public key PEM`,
    };
  }
  return null;
}

/**
 * Verify declared `rules.dependencies.tarballs` entries against the repository manifests and public
 * key files on disk: each key must name an Ed25519 SPKI public key (inline or in-root regular file)
 * and a package declared with a `file:` spec in root, workspace or separately installed manifests.
 */
export async function validatePassportDependencyTarballs(
  root: string,
  rules: { readonly dependencies?: DependenciesPolicy } | undefined,
): Promise<PassportDependencyTarballViolation[]> {
  const tarballs = rules?.dependencies?.tarballs;
  if (tarballs === undefined) return [];
  const keys = Object.keys(tarballs).sort();
  if (keys.length === 0) return [];

  const resolvedRoot = path.resolve(root);
  const realRoot = (await orNullWhenAbsent(() => realpath(resolvedRoot))) ?? resolvedRoot;
  const violations: PassportDependencyTarballViolation[] = [];
  const filePackages = await loadRepositoryFileDependencies(resolvedRoot);

  for (const key of keys) {
    const entry = tarballs[key];
    if (entry === undefined) continue;
    const keyViolation = await validateTarballPublicKey({
      resolvedRoot,
      realRoot,
      key,
      entry,
    });
    if (keyViolation !== null) violations.push(keyViolation);

    if (filePackages.status === 'missing-root') {
      violations.push({
        code: 'missing-root-manifest',
        path: 'package.json',
        key,
        message: `rules.dependencies.tarballs["${key}"] declares a signed tarball dependency, but root package.json is absent`,
      });
      continue;
    }
    if (filePackages.status === 'invalid-root') {
      violations.push({
        code: 'invalid-manifest',
        path: 'package.json',
        key,
        message: `rules.dependencies.tarballs["${key}"] cannot be checked because root package.json is not a valid regular JSON manifest`,
      });
      continue;
    }
    if (!filePackages.packages.has(key)) {
      violations.push({
        code: 'tarball-package-not-declared',
        path: PASSPORT_FILE,
        key,
        message: `rules.dependencies.tarballs["${key}"] names "${key}", which has no file: dependency declaration in root, workspace or separately installed manifests`,
      });
    }
  }
  return violations;
}
