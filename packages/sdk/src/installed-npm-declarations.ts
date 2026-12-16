import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile, readBoundedRegularFileOrNull } from './bounded-file.ts';
import { resolveConsumerDevDeliveryContext } from './consumer-dev-delivery.ts';
import {
  type ActiveConsumerDevDelivery,
  matchConsumerDevDeliverySpec,
} from './consumer-dev-delivery-spec.ts';
import { workspaceManifestFiles } from './consumer-install-roots.ts';
import { assertConsumerPath } from './consumer-update/paths.ts';
import {
  type DependencySection,
  PackageSectionsSchema,
} from './consumer-update/schemas.ts';
import { lstatOrNull } from './fs-presence.ts';
import { InstalledReleaseRefusal } from './installed-release-refusal.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

export const MANIFEST_MAX_BYTES = 1_048_576;
const MAX_STANDALONE_SCAN_DEPTH = 6;

const SKIPPED_SCAN_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  'Pods',
  'DerivedData',
  'vendor',
]);

const ManifestProbeSchema = PackageSectionsSchema.extend({
  name: z.string().optional(),
  private: z.union([z.boolean(), z.string()]).optional(),
  files: z.array(z.string()).optional(),
  workspaces: z
    .union([z.array(z.string()), z.object({ packages: z.array(z.string()) })])
    .optional(),
});

const CANONICAL_RELEASE_BOUNDARY_MANIFESTS: ReadonlySet<string> = new Set([
  'scripts/release/package.json',
  'scripts/releases/package.json',
]);

interface PublishedPackagePayload {
  readonly dir: string;
  readonly files: readonly string[];
}

function pathPrefixes(relativePath: string): string[] {
  const parts = relativePath.split('/').filter((part) => part.length > 0);
  const prefixes: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    prefixes.push(parts.slice(0, index + 1).join('/'));
  }
  return prefixes;
}

/**
 * Evaluate a package's npm `files` whitelist against a nested manifest's relative POSIX path.
 * Supports directory entries (`template`, `template/`), glob patterns, root entries (`.`, `./`),
 * and `!` negations in declaration order.
 */
function matchesNpmFilesPatterns(
  patterns: readonly string[],
  relativePath: string,
): boolean {
  const prefixes = pathPrefixes(relativePath);
  let included = false;
  for (const rawEntry of patterns) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) continue;
    const negated = trimmed.startsWith('!');
    const body = (negated ? trimmed.slice(1) : trimmed).trim();
    if (body.length === 0) continue;
    const normalized = body.replace(/^(?:\.\/|\/)+/u, '').replace(/\/+$/u, '');
    if (normalized === '' || normalized === '.') {
      included = !negated;
      continue;
    }
    const glob = new Bun.Glob(normalized);
    if (prefixes.some((prefix) => glob.match(prefix))) {
      included = !negated;
    }
  }
  return included;
}

function isPublishedPackagePayloadManifest(
  root: string,
  file: string,
  payloads: readonly PublishedPackagePayload[],
): boolean {
  if (CANONICAL_RELEASE_BOUNDARY_MANIFESTS.has(relativePosix(root, file))) return false;
  for (const payload of payloads) {
    const rel = path.relative(payload.dir, file).replaceAll('\\', '/');
    if (
      rel === '' ||
      rel === 'package.json' ||
      rel.startsWith('..') ||
      path.isAbsolute(rel)
    ) {
      continue;
    }
    if (matchesNpmFilesPatterns(payload.files, rel)) return true;
  }
  return false;
}

function isPublishablePackageWithFiles(
  parsed: z.infer<typeof ManifestProbeSchema>,
): parsed is z.infer<typeof ManifestProbeSchema> & { files: string[] } {
  return (
    parsed.private !== true && parsed.private !== 'true' && Array.isArray(parsed.files)
  );
}

interface NpmDevkitSpec {
  section: DependencySection;
  spec: string;
}

interface NpmDevkitDeclaration {
  file: string;
  relative: string;
  name?: string;
  specs: NpmDevkitSpec[];
}

export type NpmDevkitDiscovery =
  | { status: 'not-declared' }
  | { status: 'file-only'; packageFiles: string[] }
  | {
      status: 'declared';
      declarations: NpmDevkitDeclaration[];
      devDelivery?: ActiveConsumerDevDelivery;
      boundaryDevDeliveries?: ReadonlyMap<string, ActiveConsumerDevDelivery>;
    };

export interface ValidatedNpmPinEntry {
  section: DependencySection;
  name?: string;
  declaredSpec: string;
  devTarball?: {
    tarballAbsolutePath: string;
    expectedLockResolvedId: string;
  };
}

export function relativePosix(root: string, target: string): string {
  return path.relative(root, target).replaceAll('\\', '/') || '.';
}

export function formatInstallError(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function extractDevkitSpecs(
  sections: z.infer<typeof PackageSectionsSchema>,
): NpmDevkitSpec[] {
  const entries: Array<[DependencySection, Record<string, string> | undefined]> = [
    ['dependencies', sections.dependencies],
    ['devDependencies', sections.devDependencies],
    ['optionalDependencies', sections.optionalDependencies],
    ['peerDependencies', sections.peerDependencies],
  ];
  const matched: NpmDevkitSpec[] = [];
  for (const [section, record] of entries) {
    const spec = record?.[DEVKIT_PACKAGE_NAME];
    if (spec !== undefined) matched.push({ section, spec });
  }
  return matched;
}

function assertWorkspacePatternsStayInsideRoot(
  workspaces: z.infer<typeof ManifestProbeSchema>['workspaces'],
): void {
  const patterns = Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? []);
  for (const rawPattern of patterns) {
    const pattern = rawPattern.startsWith('!') ? rawPattern.slice(1) : rawPattern;
    const normalized = pattern.replace(/^\.\//, '');
    if (
      path.isAbsolute(normalized) ||
      normalized === '..' ||
      normalized.startsWith('../') ||
      normalized.includes('/../') ||
      normalized.endsWith('/..')
    ) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `package.json workspace pattern "${rawPattern}" escapes the consumer root`,
      );
    }
  }
}

async function discoverStandaloneManifestFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > MAX_STANDALONE_SCAN_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      /* tolerates: unreadable auxiliary subdirectories outside declared workspaces are skipped during standalone boundary discovery. */
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && entry.name === 'package.json' && directory !== root) {
        found.push(path.join(directory, entry.name));
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIPPED_SCAN_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const child = path.join(directory, entry.name);
      if ((await lstatOrNull(path.join(child, '.git'))) !== null) continue;
      await walk(child, depth + 1);
    }
  }
  await walk(root, 0);
  return found.sort();
}

/**
 * Find every root, workspace and standalone boundary manifest under `rootInput` that declares
 * `stitchdevkit`. Consumers declaring only `file:` archives without `.devkit/dependencies.json`
 * stay classified as unadopted archive consumers rather than npm consumers.
 */
export async function discoverNpmDevkitDeclarations(
  rootInput: string,
): Promise<NpmDevkitDiscovery> {
  const root = path.resolve(rootInput);
  const rootManifest = path.join(root, 'package.json');
  let rootText: string | null;
  try {
    rootText = await readBoundedRegularFileOrNull(rootManifest, MANIFEST_MAX_BYTES);
  } catch (cause) {
    throw new InstalledReleaseRefusal(
      'npm-manifest-unreadable',
      `package.json cannot be read (${formatInstallError(cause)})`,
    );
  }
  if (rootText === null) return { status: 'not-declared' };

  let rootParsed: z.infer<typeof ManifestProbeSchema>;
  try {
    rootParsed = ManifestProbeSchema.parse(JSON.parse(rootText));
  } catch (cause) {
    throw new InstalledReleaseRefusal(
      'npm-manifest-unreadable',
      `package.json cannot be parsed (${formatInstallError(cause)})`,
    );
  }
  assertWorkspacePatternsStayInsideRoot(rootParsed.workspaces);

  let workspaceFiles: string[];
  try {
    workspaceFiles = await workspaceManifestFiles(root);
    for (const file of workspaceFiles) {
      await assertConsumerPath(root, file, 'workspace manifest');
    }
  } catch (cause) {
    if (cause instanceof InstalledReleaseRefusal) throw cause;
    throw new InstalledReleaseRefusal(
      'npm-manifest-unreadable',
      `package.json workspaces cannot be resolved (${formatInstallError(cause)})`,
    );
  }

  const readAndParseManifest = async (
    file: string,
    relative: string,
  ): Promise<z.infer<typeof ManifestProbeSchema>> => {
    let text: string;
    try {
      await assertConsumerPath(root, file, 'package manifest');
      text = await readBoundedRegularFile(file, MANIFEST_MAX_BYTES);
    } catch (cause) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `${relative} cannot be read (${formatInstallError(cause)})`,
      );
    }
    try {
      return ManifestProbeSchema.parse(JSON.parse(text));
    } catch (cause) {
      throw new InstalledReleaseRefusal(
        'npm-manifest-unreadable',
        `${relative} cannot be parsed (${formatInstallError(cause)})`,
      );
    }
  };

  const declarations: NpmDevkitDeclaration[] = [];
  const publishedPayloads: PublishedPackagePayload[] = [];
  const recordManifest = (
    file: string,
    relative: string,
    parsed: z.infer<typeof ManifestProbeSchema>,
    collectPayload: boolean,
  ): void => {
    if (collectPayload && isPublishablePackageWithFiles(parsed)) {
      publishedPayloads.push({ dir: path.dirname(file), files: parsed.files });
    }
    const specs = extractDevkitSpecs(parsed);
    if (specs.length > 0) {
      declarations.push({
        file,
        relative,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        specs,
      });
    }
  };

  /*
   * Phase 1: root and declared workspace packages are always consumer boundaries and may
   * declare `files` payloads (such as published starter templates) whose nested manifests
   * belong to shipped end-user assets rather than this repository's own install boundaries.
   */
  const knownFiles = new Set<string>([rootManifest, ...workspaceFiles]);
  recordManifest(rootManifest, relativePosix(root, rootManifest), rootParsed, true);
  for (const file of [...new Set(workspaceFiles)].sort()) {
    if (file === rootManifest) continue;
    const relative = relativePosix(root, file);
    recordManifest(file, relative, await readAndParseManifest(file, relative), true);
  }

  /*
   * Phase 2: standalone manifests outside workspace membership, skipping nested manifests
   * shipped inside an enclosing publishable package's `files` payload before reading them.
   */
  const standaloneFiles = await discoverStandaloneManifestFiles(root);
  for (const file of standaloneFiles) {
    if (knownFiles.has(file)) continue;
    if (isPublishedPackagePayloadManifest(root, file, publishedPayloads)) continue;
    const relative = relativePosix(root, file);
    recordManifest(file, relative, await readAndParseManifest(file, relative), false);
  }

  declarations.sort((left, right) => left.file.localeCompare(right.file));

  const devContext = await resolveConsumerDevDeliveryContext({
    root,
    manifestFiles: declarations.map((entry) => entry.file),
  });
  if (devContext.status === 'invalid') {
    throw new InstalledReleaseRefusal('npm-version-not-exact', devContext.reason);
  }
  if (declarations.length === 0) return { status: 'not-declared' };
  if (devContext.status === 'active') {
    return {
      status: 'declared',
      declarations,
      devDelivery: devContext.rootDevDelivery,
      boundaryDevDeliveries: devContext.boundaryDevDeliveries,
    };
  }
  const allFileSpecs = declarations.every((entry) =>
    entry.specs.every((item) => item.spec.startsWith('file:')),
  );
  if (allFileSpecs) {
    return {
      status: 'file-only',
      packageFiles: declarations.map((entry) => entry.relative),
    };
  }
  return { status: 'declared', declarations };
}

export function validateDeclaredPins(
  declarations: readonly NpmDevkitDeclaration[],
  devDeliveryContext?: {
    readonly devDelivery?: ActiveConsumerDevDelivery;
    readonly boundaryDevDeliveries?: ReadonlyMap<string, ActiveConsumerDevDelivery>;
  },
): {
  version: string;
  packageFiles: string[];
  absolutePackageFiles: string[];
  declarationsByFile: Map<string, ValidatedNpmPinEntry>;
} {
  const devDelivery = devDeliveryContext?.devDelivery;
  const pinned: Array<{
    relative: string;
    file: string;
    version: string;
    section: DependencySection;
    declaredSpec: string;
    devTarball?: {
      tarballAbsolutePath: string;
      expectedLockResolvedId: string;
    };
    name?: string;
  }> = [];
  for (const declaration of declarations) {
    if (declaration.specs.length !== 1) {
      throw new InstalledReleaseRefusal(
        'npm-spec-invalid',
        `${declaration.relative} declares ${DEVKIT_PACKAGE_NAME} in more than one dependency section (${declaration.specs.map((item) => item.section).join(', ')})`,
      );
    }
    const entry = declaration.specs[0];
    const spec = entry?.spec ?? '';
    if (!entry) {
      throw new InstalledReleaseRefusal(
        'npm-version-not-exact',
        `${declaration.relative} declares ${DEVKIT_PACKAGE_NAME} as "${spec}"; an npm consumer must pin an exact semantic version`,
      );
    }
    if (devDelivery !== undefined) {
      const matched = matchConsumerDevDeliverySpec({
        manifestFile: declaration.file,
        spec,
        rootDevDelivery: devDelivery,
        ...(devDeliveryContext?.boundaryDevDeliveries === undefined
          ? {}
          : { boundaryDevDeliveries: devDeliveryContext.boundaryDevDeliveries }),
      });
      if (matched === null) {
        if (SemanticVersionSchema.safeParse(spec).success) {
          throw new InstalledReleaseRefusal(
            'npm-version-mismatch',
            `Consumer manifests disagree on the ${DEVKIT_PACKAGE_NAME} version: ${declaration.relative} (${spec}), active dev-delivery (${devDelivery.version})`,
          );
        }
        throw new InstalledReleaseRefusal(
          'npm-version-not-exact',
          `${declaration.relative} declares ${DEVKIT_PACKAGE_NAME} as "${spec}"; an npm consumer must pin an exact semantic version`,
        );
      }
      pinned.push({
        relative: declaration.relative,
        file: declaration.file,
        version: matched.kind === 'dev-tarball' ? devDelivery.version : matched.version,
        section: entry.section,
        declaredSpec: spec,
        ...(matched.kind === 'dev-tarball'
          ? {
              devTarball: {
                tarballAbsolutePath: matched.tarballAbsolutePath,
                expectedLockResolvedId: matched.expectedLockResolvedId,
              },
            }
          : {}),
        ...(declaration.name !== undefined ? { name: declaration.name } : {}),
      });
      continue;
    }
    if (!SemanticVersionSchema.safeParse(spec).success) {
      throw new InstalledReleaseRefusal(
        'npm-version-not-exact',
        `${declaration.relative} declares ${DEVKIT_PACKAGE_NAME} as "${spec}"; an npm consumer must pin an exact semantic version`,
      );
    }
    pinned.push({
      relative: declaration.relative,
      file: declaration.file,
      version: spec,
      section: entry.section,
      declaredSpec: spec,
      ...(declaration.name !== undefined ? { name: declaration.name } : {}),
    });
  }
  const versions = [...new Set(pinned.map((entry) => entry.version))];
  if (versions.length !== 1 || !versions[0]) {
    const details = pinned
      .map((entry) => `${entry.relative} (${entry.version})`)
      .join(', ');
    throw new InstalledReleaseRefusal(
      'npm-version-mismatch',
      `Consumer manifests disagree on the ${DEVKIT_PACKAGE_NAME} version: ${details}`,
    );
  }
  const declarationsByFile = new Map<string, ValidatedNpmPinEntry>();
  for (const entry of pinned) {
    declarationsByFile.set(entry.file, {
      section: entry.section,
      declaredSpec: entry.declaredSpec,
      ...(entry.devTarball !== undefined ? { devTarball: entry.devTarball } : {}),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
    });
  }
  return {
    version: versions[0],
    packageFiles: pinned.map((entry) => entry.relative),
    absolutePackageFiles: pinned.map((entry) => entry.file),
    declarationsByFile,
  };
}
