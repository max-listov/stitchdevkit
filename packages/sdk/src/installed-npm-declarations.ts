import path from 'node:path';
import { resolveConsumerDevDeliveryContext } from './consumer-dev-delivery.ts';
import {
  type ActiveConsumerDevDelivery,
  extractDevkitManifestSpecs,
  matchConsumerDevDeliverySpec,
} from './consumer-dev-delivery-spec.ts';
import { discoverConsumerManifests } from './consumer-manifest-discovery.ts';
import type { DependencySection } from './consumer-update/schemas.ts';
import { InstalledReleaseRefusal } from './installed-release-refusal.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { SemanticVersionSchema } from './semantic-version.ts';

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

/**
 * Find every root, workspace and standalone boundary manifest under `rootInput` that declares
 * `stitchdevkit`. Consumers declaring only `file:` archives without `.devkit/dependencies.json`
 * stay classified as `file-only` unless an intact DevKit preview receipt is present.
 */
export async function discoverNpmDevkitDeclarations(
  rootInput: string,
): Promise<NpmDevkitDiscovery> {
  const root = path.resolve(rootInput);
  const { rootMissing, manifests } = await discoverConsumerManifests(root, {
    strict: true,
  });
  if (rootMissing) return { status: 'not-declared' };

  const declarations: NpmDevkitDeclaration[] = [];
  for (const entry of manifests) {
    if (entry.parsed === null) continue;
    const specs = extractDevkitManifestSpecs(entry.parsed);
    if (specs.length > 0) {
      declarations.push({
        file: entry.file,
        relative: entry.relative,
        ...(entry.parsed.name !== undefined ? { name: entry.parsed.name } : {}),
        specs,
      });
    }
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
      });
      if (matched === null) {
        if (SemanticVersionSchema.safeParse(spec).success) {
          throw new InstalledReleaseRefusal(
            'npm-version-mismatch',
            `Consumer manifests disagree on the ${DEVKIT_PACKAGE_NAME} version: ${declaration.relative} (${spec}), active DevKit preview (${devDelivery.version})`,
          );
        }
        throw new InstalledReleaseRefusal(
          'npm-version-not-exact',
          `${declaration.relative} declares ${DEVKIT_PACKAGE_NAME} as "${spec}"; every manifest under a DevKit preview must point at the preview archive`,
        );
      }
      pinned.push({
        relative: declaration.relative,
        file: declaration.file,
        version: devDelivery.version,
        section: entry.section,
        declaredSpec: spec,
        devTarball: {
          tarballAbsolutePath: matched.tarballAbsolutePath,
          expectedLockResolvedId: matched.expectedLockResolvedId,
        },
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
