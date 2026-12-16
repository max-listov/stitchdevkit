import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  ambientEnvironmentWithoutInspector,
  requireExitZero,
  runFiniteCommand,
} from '../command.ts';
import { resolveConsumerInstallRoots } from '../consumer-install-roots.ts';
import { orderInstallRootsDeepestFirst } from '../consumer-update/install-order.ts';
import { assertConsumerPath } from '../consumer-update/paths.ts';
import { readTextOrNull } from '../fs-presence.ts';
import { relativePosix } from '../installed-npm-declarations.ts';
import { restoreManifestPreservingEdits, rewriteManifestForTrial } from './manifest.ts';

/*
 * A trial puts the archive of a package's working tree into a consumer for a while and gives the
 * consumer back exactly as it was. It is one mechanism for every package of the family: DevKit's
 * own `dev:deliver --consumer` and `devkit preview try` both write it. What it keeps is the bytes
 * of every manifest it rewrites and every lockfile an install may change, taken before the first
 * trial; what it gives back is those bytes, keeping any edit made meanwhile that is not its own.
 */

const INSTALL_TIMEOUT_MS = 600_000;
const INSTALL_OUTPUT_LIMIT = 4 * 1024 * 1024;

/** The bytes a trial gives back: the root manifest and lockfile, and those of other boundaries by relative path. */
export interface TrialOriginals {
  readonly packageJson: string;
  readonly bunLock: string | null;
  readonly extraPackageJsons?: Record<string, string>;
  readonly extraBunLocks?: Record<string, string | null>;
}

/** What a trial rewrites and where it installs, with the bytes it gives back. */
export interface TrialTargets {
  readonly originals: TrialOriginals;
  readonly targetManifests: readonly string[];
  readonly installRoots: readonly string[];
}

/**
 * Take the targets of a first trial: the manifests it rewrites (absolute) and their boundaries. The
 * root manifest and lockfile are kept whether the trial rewrites the root or not, because an install
 * of a workspace changes the root lockfile.
 */
export async function captureTrialTargets(input: {
  consumerRoot: string;
  manifests: readonly string[];
}): Promise<TrialTargets> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const rootManifest = path.join(consumerRoot, 'package.json');
  const targetManifests = [...new Set(input.manifests)].sort();
  const topology = await resolveConsumerInstallRoots(consumerRoot, targetManifests);
  const installRoots = orderInstallRootsDeepestFirst([consumerRoot, ...topology.roots]);
  const extraPackageJsons: Record<string, string> = {};
  for (const file of targetManifests) {
    if (file === rootManifest) continue;
    await assertConsumerPath(consumerRoot, file, 'package manifest');
    extraPackageJsons[relativePosix(consumerRoot, file)] = await readFile(file, 'utf8');
  }
  const extraBunLocks: Record<string, string | null> = {};
  for (const boundary of installRoots) {
    if (boundary === consumerRoot) continue;
    const lockPath = path.join(boundary, 'bun.lock');
    await assertConsumerPath(consumerRoot, lockPath, 'lockfile');
    extraBunLocks[relativePosix(consumerRoot, lockPath)] = await readTextOrNull(lockPath);
  }
  return {
    originals: {
      packageJson: await readFile(rootManifest, 'utf8'),
      bunLock: await readTextOrNull(path.join(consumerRoot, 'bun.lock')),
      ...(Object.keys(extraPackageJsons).length > 0 ? { extraPackageJsons } : {}),
      ...(Object.keys(extraBunLocks).length > 0 ? { extraBunLocks } : {}),
    },
    targetManifests,
    installRoots,
  };
}

/**
 * The targets of a trial already in place: a second trial keeps the bytes the first one took. It
 * rewrites the manifests it rewrote, the root one unless `rootRewritten` is false.
 */
export async function trialTargetsOf(
  consumerRootInput: string,
  originals: TrialOriginals,
  rootRewritten = true,
): Promise<TrialTargets> {
  const consumerRoot = path.resolve(consumerRootInput);
  const manifests: string[] = rootRewritten
    ? [path.join(consumerRoot, 'package.json')]
    : [];
  for (const rel of Object.keys(originals.extraPackageJsons ?? {}).sort()) {
    const abs = path.resolve(consumerRoot, rel);
    await assertConsumerPath(consumerRoot, abs, 'backed-up package manifest');
    manifests.push(abs);
  }
  const boundaries: string[] = [];
  for (const rel of Object.keys(originals.extraBunLocks ?? {}).sort()) {
    const abs = path.resolve(consumerRoot, rel);
    await assertConsumerPath(consumerRoot, abs, 'backed-up lockfile');
    boundaries.push(path.dirname(abs));
  }
  return {
    /* Only the bytes: a receipt handed in as `originals` carries fields of its own. */
    originals: {
      packageJson: originals.packageJson,
      bunLock: originals.bunLock,
      ...(originals.extraPackageJsons
        ? { extraPackageJsons: originals.extraPackageJsons }
        : {}),
      ...(originals.extraBunLocks ? { extraBunLocks: originals.extraBunLocks } : {}),
    },
    targetManifests: [...new Set(manifests)].sort(),
    installRoots: orderInstallRootsDeepestFirst([consumerRoot, ...boundaries]),
  };
}

/** `bun install` at one boundary, with the package's old installation removed first. */
async function installBoundary(input: {
  cwd: string;
  name: string;
  frozen: boolean;
  label: string;
}): Promise<void> {
  await rm(path.join(input.cwd, 'node_modules', input.name), {
    recursive: true,
    force: true,
  });
  const outcome = await runFiniteCommand({
    argv: ['bun', 'install', ...(input.frozen ? ['--frozen-lockfile'] : [])],
    cwd: input.cwd,
    environment: ambientEnvironmentWithoutInspector(),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: INSTALL_OUTPUT_LIMIT } },
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  requireExitZero(outcome, `${input.label} (${input.cwd})`);
}

/** Point every target manifest at the archive and install every boundary, deepest first. */
export async function installTrial(input: {
  consumerRoot: string;
  name: string;
  targets: TrialTargets;
  /** The spec that names the archive from one manifest. */
  specFor: (manifestFile: string) => string;
}): Promise<void> {
  const consumerRoot = path.resolve(input.consumerRoot);
  for (const manifestFile of input.targets.targetManifests)
    await rewriteManifestForTrial({
      consumerRoot,
      manifestFile,
      name: input.name,
      spec: input.specFor(manifestFile),
    });
  for (const cwd of input.targets.installRoots)
    await installBoundary({
      cwd,
      name: input.name,
      frozen: false,
      label: `bun install ${input.name} trial into consumer`,
    });
}

/** The install boundary a manifest belongs to: the nearest backed-up lockfile directory above it, else the root. */
function boundaryOf(
  consumerRoot: string,
  manifestFile: string,
  boundaries: ReadonlySet<string>,
): string {
  let candidate = path.dirname(manifestFile);
  while (candidate !== consumerRoot) {
    if (boundaries.has(candidate)) return candidate;
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return consumerRoot;
}

/**
 * Give the consumer back: every manifest and lockfile its original bytes (an edit made meanwhile
 * that is not the trial's is kept), `cleanup` takes the trial's own files away, and every boundary
 * installs again, frozen where its lockfile is the original one.
 */
export async function restoreTrial(input: {
  consumerRoot: string;
  name: string;
  originals: TrialOriginals;
  specFor: (manifestFile: string) => string;
  cleanup: () => Promise<void>;
}): Promise<void> {
  const consumerRoot = path.resolve(input.consumerRoot);
  const { originals } = input;
  const manifestWrites: Array<{ abs: string; content: string }> = [
    { abs: path.join(consumerRoot, 'package.json'), content: originals.packageJson },
  ];
  for (const [rel, content] of Object.entries(originals.extraPackageJsons ?? {})) {
    const abs = path.resolve(consumerRoot, rel);
    await assertConsumerPath(consumerRoot, abs, 'backed-up package manifest');
    manifestWrites.push({ abs, content });
  }
  const lockRestores: Array<{ abs: string; boundary: string; content: string | null }> = [
    {
      abs: path.join(consumerRoot, 'bun.lock'),
      boundary: consumerRoot,
      content: originals.bunLock,
    },
  ];
  for (const [rel, content] of Object.entries(originals.extraBunLocks ?? {})) {
    const abs = path.resolve(consumerRoot, rel);
    await assertConsumerPath(consumerRoot, abs, 'backed-up lockfile');
    lockRestores.push({ abs, boundary: path.dirname(abs), content });
  }
  const boundaries = new Set(lockRestores.map(({ boundary }) => boundary));
  const dirtyBoundaries = new Set<string>();
  for (const { abs, content } of manifestWrites) {
    const restored = await restoreManifestPreservingEdits({
      manifestFile: abs,
      backupContent: content,
      name: input.name,
      trialSpec: input.specFor(abs),
    });
    if (!restored.dependenciesUnchanged)
      dirtyBoundaries.add(boundaryOf(consumerRoot, abs, boundaries));
  }
  for (const { abs, content } of lockRestores) {
    if (content !== null) await writeFileAtomic(abs, content);
    else await rm(abs, { force: true });
  }
  await input.cleanup();
  const frozen = new Map(
    lockRestores.map(({ boundary, content }): [string, boolean] => [
      boundary,
      content !== null && !dirtyBoundaries.has(boundary),
    ]),
  );
  for (const cwd of orderInstallRootsDeepestFirst([...boundaries]))
    await installBoundary({
      cwd,
      name: input.name,
      frozen: frozen.get(cwd) ?? false,
      label: `bun install restore consumer after ${input.name} trial`,
    });
}
