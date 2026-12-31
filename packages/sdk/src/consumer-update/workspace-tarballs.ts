import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { type CommandEnvironment, runFiniteCommand } from '../command.ts';
import { workspaceManifestFiles } from '../consumer-install-roots.ts';
import { statOrNull } from '../fs-presence.ts';
import { withSharedUmask } from '../shared-umask.ts';
import { INSTALL_COMMAND_TIMEOUT_MS } from './budgets.ts';
import { assertConsumerPath } from './paths.ts';
import { PackageSectionsSchema } from './schemas.ts';

const WARMUP_OUTPUT_MAX_BYTES = 1024 * 1024;
const MANIFEST_MAX_BYTES = 1_048_576;

function extractRelativeTarballPath(spec: string): string | null {
  const candidate = spec.startsWith('file:')
    ? spec.slice('file:'.length)
    : spec.startsWith('./') || spec.startsWith('../')
      ? spec
      : null;
  if (candidate === null || candidate.length === 0 || path.isAbsolute(candidate)) {
    return null;
  }
  const lowered = candidate.toLowerCase();
  return lowered.endsWith('.tgz') || lowered.endsWith('.tar.gz') ? candidate : null;
}

async function discoverWorkspaceRelativeTarballs(
  consumerRoot: string,
  installRoot: string,
): Promise<string[]> {
  const resolvedInstallRoot = path.resolve(installRoot);
  const manifests = await workspaceManifestFiles(resolvedInstallRoot);
  const discovered = new Set<string>();

  for (const manifestFile of manifests) {
    const manifestDir = path.dirname(path.resolve(manifestFile));
    if (manifestDir === resolvedInstallRoot) continue;
    const text = await readBoundedRegularFileOrNull(manifestFile, MANIFEST_MAX_BYTES);
    if (text === null) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // tolerates: malformed workspace manifest is left for bun install to diagnose directly.
      continue;
    }
    const parsed = PackageSectionsSchema.safeParse(raw);
    if (!parsed.success) continue;
    const sections = [
      parsed.data.dependencies,
      parsed.data.devDependencies,
      parsed.data.optionalDependencies,
      parsed.data.peerDependencies,
    ];
    for (const group of sections) {
      if (!group) continue;
      for (const spec of Object.values(group)) {
        const relativeTarball = extractRelativeTarballPath(spec);
        if (relativeTarball === null) continue;
        const resolvedTarball = path.resolve(manifestDir, relativeTarball);
        /* Fail closed if any workspace tarball reference or symlink escapes the consumer root. */
        await assertConsumerPath(
          consumerRoot,
          resolvedTarball,
          'workspace vendored tarball',
        );
        const info = await statOrNull(resolvedTarball);
        if (info?.isFile()) discovered.add(resolvedTarball);
      }
    }
  }
  return [...discovered].sort();
}

/**
 * Populate Bun's content-addressed tarball cache for workspace-relative vendored `.tgz`/`.tar.gz`
 * archives before `bun install` runs against an empty or moved-aside `node_modules`.
 *
 * Bun writes workspace-relative tarball paths verbatim into `bun.lock` (for example
 * `pkg@../../data/vendor/pkg.tgz`). When `node_modules` is absent and the cache is cold, peer
 * or graph traversal during install resolves that path against `installRoot` instead of the
 * declaring workspace directory and fails with ENOENT. Warming the cache with `--ignore-scripts`
 * and `--offline` using absolute confined paths populates Bun's exact SHA-512 cache entries
 * without modifying `bun.lock`, running scripts, or touching the network.
 */
export async function warmWorkspaceTarballCache(input: {
  consumerRoot: string;
  installRoot: string;
  bunExecutable: string;
  temporary: string;
  environment: CommandEnvironment;
  signal?: AbortSignal;
}): Promise<string[]> {
  const tarballs = await discoverWorkspaceRelativeTarballs(
    input.consumerRoot,
    input.installRoot,
  );
  if (tarballs.length === 0) return [];

  const warmupDir = path.join(input.temporary, `tarball-warmup-${randomUUID()}`);
  await mkdir(warmupDir, { recursive: true });
  try {
    const dependencies: Record<string, string> = {};
    for (const [index, tarball] of tarballs.entries()) {
      dependencies[`devkit-warmup-${index}`] = `file:${tarball}`;
    }
    await writeFile(
      path.join(warmupDir, 'package.json'),
      `${JSON.stringify(
        {
          name: 'devkit-workspace-tarball-warmup',
          private: true,
          dependencies,
        },
        null,
        2,
      )}\n`,
    );

    const bunfigPath = path.join(path.resolve(input.installRoot), 'bunfig.toml');
    const bunfigStat = await statOrNull(bunfigPath);
    if (bunfigStat?.isFile()) {
      await assertConsumerPath(input.consumerRoot, bunfigPath, 'workspace bunfig.toml');
    }
    const argv: [string, ...string[]] = [
      input.bunExecutable,
      'install',
      '--ignore-scripts',
      '--offline',
      ...(bunfigStat?.isFile() ? [`--config=${bunfigPath}`] : []),
    ];

    /*
     * `--offline` may exit non-zero if a vendored tarball declares uncached transitive registry
     * dependencies, after Bun has already extracted every local tarball into its cache; the
     * subsequent real `bun install` in `installRoot` enforces the full resolution exit status.
     */
    await withSharedUmask(() =>
      runFiniteCommand({
        argv,
        cwd: warmupDir,
        environment: input.environment,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: WARMUP_OUTPUT_MAX_BYTES } },
        timeoutMs: INSTALL_COMMAND_TIMEOUT_MS,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    );
    return tarballs;
  } finally {
    await rm(warmupDir, { recursive: true, force: true });
  }
}
