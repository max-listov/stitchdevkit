import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { DEVKIT_PACKAGE_NAME } from '../../../src/package-identity.ts';
import { canonicalRepositoryPath } from '../system/canonical-repository-path.ts';
import { readGitText } from '../system/repository-path.ts';

const JsonObjectSchema = z.record(z.string(), z.unknown());
const DependencySectionSchema = z.record(z.string(), z.string());
const dependencySections: string[] = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const dependencySectionNames = new Set<string>(dependencySections);
const devKitPackageNames = new Set<string>([DEVKIT_PACKAGE_NAME]);

export type AdoptionArtifactPaths = Map<
  string,
  { archive: string; manifest: string | null }
>;
type AdoptionReceipt = { dependencies: Record<string, { packageFiles: string[] }> };

function dependencySpec(raw: Record<string, unknown>, name: string): string {
  const matches = dependencySections.flatMap((section) => {
    const dependencies = DependencySectionSchema.optional().parse(raw[section]);
    const spec = dependencies?.[name];
    return spec === undefined ? [] : [spec];
  });
  if (matches.length !== 1) {
    throw new Error(`${name} must occur in exactly one dependency section`);
  }
  const spec = matches[0];
  if (!spec) throw new Error(`${name} dependency spec is unavailable`);
  return spec;
}

function resolvedFileSpec(packageFile: string, spec: string): string {
  if (!spec.startsWith('file:')) {
    throw new Error(`Expected file dependency in ${packageFile}`);
  }
  return canonicalRepositoryPath(
    path.posix.join(path.posix.dirname(packageFile), spec.slice(5)),
  );
}

function withoutDevKitDependencies(
  raw: Record<string, unknown>,
  receipt: AdoptionReceipt,
  packageFile: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => {
      if (!dependencySectionNames.has(key)) return [key, value];
      const dependencies = DependencySectionSchema.parse(value);
      return [
        key,
        Object.fromEntries(
          Object.entries(dependencies).filter(
            ([name]) => !receipt.dependencies[name]?.packageFiles.includes(packageFile),
          ),
        ),
      ];
    }),
  );
}

function withoutDevKitLockEntries(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((entry) => typeof entry !== 'string' || !devKitPackageNames.has(entry))
      .map(withoutDevKitLockEntries);
  }
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !devKitPackageNames.has(key))
      .map(([key, entry]) => [key, withoutDevKitLockEntries(entry)]),
  );
}

export async function lockFileIsManaged(input: {
  projectRoot: string;
  activeSha: string;
  targetSha: string;
  lockFile: string;
}): Promise<boolean> {
  const [activeText, targetText] = await Promise.all([
    readGitText({ ...input, sha: input.activeSha, pathname: input.lockFile }),
    readGitText({ ...input, sha: input.targetSha, pathname: input.lockFile }),
  ]);
  if (!activeText || !targetText) return false;
  const active = z.unknown().parse(Bun.JSONC.parse(activeText));
  const target = z.unknown().parse(Bun.JSONC.parse(targetText));
  return (
    canonicalJson(withoutDevKitLockEntries(active)) ===
    canonicalJson(withoutDevKitLockEntries(target))
  );
}

export async function packageFileIsManaged(input: {
  projectRoot: string;
  activeSha: string;
  targetSha: string;
  packageFile: string;
  activeReceipt: AdoptionReceipt;
  targetReceipt: AdoptionReceipt;
  activeArtifacts: AdoptionArtifactPaths;
  targetArtifacts: AdoptionArtifactPaths;
}): Promise<boolean> {
  const [activeText, targetText] = await Promise.all([
    readGitText({ ...input, sha: input.activeSha, pathname: input.packageFile }),
    readGitText({ ...input, sha: input.targetSha, pathname: input.packageFile }),
  ]);
  if (!activeText || !targetText) return false;
  const activeRaw = JsonObjectSchema.parse(JSON.parse(activeText));
  const targetRaw = JsonObjectSchema.parse(JSON.parse(targetText));
  if (
    canonicalJson(
      withoutDevKitDependencies(activeRaw, input.activeReceipt, input.packageFile),
    ) !==
    canonicalJson(
      withoutDevKitDependencies(targetRaw, input.targetReceipt, input.packageFile),
    )
  ) {
    return false;
  }
  for (const name of devKitPackageNames) {
    const activeOwns = input.activeReceipt.dependencies[name]?.packageFiles.includes(
      input.packageFile,
    );
    const targetOwns = input.targetReceipt.dependencies[name]?.packageFiles.includes(
      input.packageFile,
    );
    if (!activeOwns && !targetOwns) continue;
    const activeArtifact = input.activeArtifacts.get(name);
    const targetArtifact = input.targetArtifacts.get(name);
    if (
      activeOwns &&
      (!activeArtifact ||
        resolvedFileSpec(input.packageFile, dependencySpec(activeRaw, name)) !==
          activeArtifact.archive)
    )
      return false;
    if (
      targetOwns &&
      (!targetArtifact ||
        resolvedFileSpec(input.packageFile, dependencySpec(targetRaw, name)) !==
          targetArtifact.archive)
    )
      return false;
    if (activeOwns !== targetOwns) return false;
  }
  return true;
}
