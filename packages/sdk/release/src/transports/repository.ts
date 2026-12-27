import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  type EnvironmentFileState,
  EnvironmentFileStateSchema,
  readEnvironmentFileState,
} from '../build/environment-file-state.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { DeploymentRootReadSchema } from '../deployment/roots.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  bundledRef,
  verifiedBundledProductTag,
} from '../engine/stages/product-source-bundle.ts';
import {
  isUnsettledInitialProjection,
  readServingCompositionState,
  SERVING_COMPOSITION_PROJECTION,
  type ServingComposition,
  ServingCompositionSchema,
  unsettledServingMessage,
} from '../plan/serving-composition.ts';
import { ServingCompositionRefusal } from '../plan/serving-composition-refusal.ts';
import { readProductReleaseSource } from '../product/product-release-preflight.ts';
import { assertReleaseMovesForward } from '../product/production-forwardness.ts';
import {
  type ProductionIdentity,
  ProductionIdentitySchema,
  parseCurrentReleaseSha,
  productionLineagePaths,
  readTrustedLineageAnchor,
} from '../product/production-lineage.ts';
import { portableNodeScript } from './portable-userland.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import type { DeployMode } from './schemas.ts';
import { SNAPSHOT_REF_PREFIX } from './snapshot-tree.ts';
import { targetSsh } from './target-ssh.ts';

/**
 * Whether the machine running the command holds production's identity itself.
 *
 * The hosted transport exists so that a release needs no access from the
 * operator's machine to production: the runner's key sits in production's
 * `authorized_keys`, the operator's need not. Reading the current runtime over
 * ssh before the transport was chosen made that promise false. The fork was
 * `local` against everything else, so a dispatch that would have handed the
 * work to the runner failed before it could — with a permission error naming
 * exactly the access the mode was chosen to avoid. Measured at a consumer: a
 * machine whose transit to production had been dead for a day watched
 * `--direct` fail as it should and `--actions` fail identically, so the fallback
 * was unavailable for the same reason as the path it was meant to replace.
 *
 * `actions` therefore reads nothing here. The work goes to a run that checks
 * the tree out again and re-derives the plan through this same entry — where
 * the read happens under `dispatched`, on a machine that does hold the access.
 * `local` deploys the machine it runs on and reads its own disk; `direct` and
 * `dispatched` deploy production from a machine that must reach it anyway.
 *
 * It answers one question for two callers on purpose. A dispatcher that never
 * read production also has no plan of its own to hold the run to, and stating
 * that twice is how the two would drift apart.
 */
export function dispatcherKnowsProductionIdentity(mode: DeployMode): boolean {
  return mode !== 'actions';
}

/** Resolve a node-owned root without building or shipping a runner. */
export async function bindRemoteDeploymentRuntime(
  config: ReleaseDeployConfig,
  ssh: string,
): Promise<ReleaseDeployConfig> {
  if (config.project.runtimeRoot) return config;
  const identity = resolveReleaseObservationIdentity(config.project);
  if (!identity) throw new Error('release-remote-deployment-identity-unavailable');
  const remote = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand([
      'apps',
      'deployment-root',
      identity.projectId,
      identity.deploymentId,
      identity.environment,
      '--json',
    ]),
  });
  const response = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  const placement = DeploymentRootReadSchema.parse(JSON.parse(response.stdout));
  if (
    canonicalJson(placement.identity) !== canonicalJson(identity) ||
    !placement.runtimeRoot
  )
    throw new Error('release-remote-deployment-root-unassigned');
  return {
    ...config,
    project: { ...config.project, runtimeRoot: placement.runtimeRoot },
  };
}

export async function resolveActiveProductionSha(
  config: ReleaseDeployConfig,
  sshExecutable = 'ssh',
  signal?: AbortSignal,
): Promise<string | null> {
  return (
    (await readRemoteProductionIdentity(config, sshExecutable, false, signal))
      ?.runtimeSha ?? null
  );
}

export async function resolveProductionIdentity(
  config: ReleaseDeployConfig,
  sshExecutable = 'ssh',
): Promise<ProductionIdentity | null> {
  return readRemoteProductionIdentity(config, sshExecutable, true);
}

/** Recovery of an unbound release needs the authenticated pointer, not a future binding descriptor. */
async function readRemoteProductionIdentity(
  config: ReleaseDeployConfig,
  sshExecutable: string,
  includeComposition: boolean,
  signal?: AbortSignal,
): Promise<ProductionIdentity | null> {
  const pointer = productionLineagePaths(releaseRuntimeRoot(config.project)).pointer;
  const remote = await targetSsh({
    ssh: sshExecutable,
    target: config.project,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      currentReleaseNodeScript(),
      'release-current',
      path.join(releaseRuntimeRoot(config.project), 'current'),
      pointer,
      SERVING_COMPOSITION_PROJECTION,
      includeComposition ? 'composition' : 'identity',
      config.project.environmentFile,
    ]),
  });
  const current = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    signal,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const environment =
    resolveReleaseObservationIdentity(config.project)?.environment ?? 'production';
  if (current.exitCode !== 0) {
    const lines = current.stderr
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const code = lines.at(-1) ?? '';
    if (code === 'serving-composition-unsettled')
      throw new ServingCompositionRefusal(
        'serving-composition-unsettled',
        unsettledServingMessage(environment),
      );
    if (code === 'serving-composition-evidence-missing')
      throw new ServingCompositionRefusal(
        'serving-composition-invalid',
        `the active release in environment "${environment}" has no process activation evidence`,
      );
    if (code === 'serving-composition-invalid')
      throw new ServingCompositionRefusal(
        'serving-composition-invalid',
        `the active release marker in environment "${environment}" is unreadable or invalid`,
      );
    if (code === 'serving-composition-environment-unreadable')
      throw new ServingCompositionRefusal(
        'serving-composition-environment-unreadable',
        `the environment file ${config.project.environmentFile} in environment "${environment}" cannot be read, so the plan cannot tell whether the outputs it would reuse were built with it`,
      );
    const label =
      environment === 'production'
        ? 'Production release identity'
        : `Release identity for "${environment}"`;
    throw new Error(`${label} is unavailable: ${current.stderr}`);
  }
  if (!current.stdout) return null;
  const [identityLine, compositionLine, extraLine] = current.stdout.trim().split('\n');
  const scopePrefix =
    environment === 'production' ? 'Production' : `Environment "${environment}"`;
  if (extraLine !== undefined)
    throw new Error(`${scopePrefix} composition response is invalid`);
  const [runtimeSha, lineageAnchorSha, extra] = (identityLine ?? '').split(/\s+/u);
  if (!runtimeSha || !lineageAnchorSha || extra !== undefined) {
    throw new Error(`${scopePrefix} lineage response is invalid`);
  }
  const currentLink = path.join(releaseRuntimeRoot(config.project), 'current');
  const validatedRuntimeSha = parseCurrentReleaseSha(runtimeSha, currentLink);
  let servingComposition: ServingComposition | undefined;
  let environmentFile: EnvironmentFileState | undefined;
  if (compositionLine) {
    const parsedComposition: unknown = JSON.parse(compositionLine);
    if (isUnsettledInitialProjection(parsedComposition)) return null;
    const { environmentFile: projectedEnvironmentFile, ...composition } = z
      .looseObject({ environmentFile: z.unknown() })
      .parse(parsedComposition);
    servingComposition = ServingCompositionSchema.parse(composition);
    environmentFile = EnvironmentFileStateSchema.parse(projectedEnvironmentFile);
  }
  return ProductionIdentitySchema.parse({
    runtimeSha: validatedRuntimeSha,
    lineageAnchorSha,
    ...(servingComposition ? { servingComposition } : {}),
    ...(environmentFile ? { environmentFile } : {}),
  });
}

export async function resolveLocalProductionIdentity(
  config: ReleaseDeployConfig,
): Promise<ProductionIdentity | null> {
  const environment =
    resolveReleaseObservationIdentity(config.project)?.environment ?? 'production';
  const current = path.join(releaseRuntimeRoot(config.project), 'current');
  try {
    const status = await lstat(current);
    if (!status.isSymbolicLink()) {
      const label =
        environment === 'production' ? 'Local production' : `Local "${environment}"`;
      throw new Error(`${label} current exists but is not a symlink`);
    }
    const runtimeSha = parseCurrentReleaseSha(
      path.basename(await realpath(current)),
      current,
    );
    const compositionState = await readServingCompositionState(
      releaseRuntimeRoot(config.project),
      environment,
    );
    if (compositionState.status === 'unsettled-initial') return null;
    const servingComposition =
      compositionState.status === 'settled' ? compositionState.composition : null;
    return ProductionIdentitySchema.parse({
      runtimeSha,
      ...(servingComposition
        ? {
            servingComposition,
            environmentFile: await readEnvironmentFileState(
              config.project.environmentFile,
            ),
          }
        : {}),
      lineageAnchorSha: await readTrustedLineageAnchor(
        releaseRuntimeRoot(config.project),
        runtimeSha,
      ),
    });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * The single prerequisite commit that an incremental `source.bundle` would exclude, or `null`
 * when the bundle must carry full history (no active release yet, or no parent commit exists).
 */
async function resolveBundleExclusionCommit(input: {
  projectRoot: string;
  sha: string;
  activeSha: string | null;
  snapshot: { baseSha: string; parentSha: string } | null;
}): Promise<string | null> {
  if (!input.activeSha) return null;
  const exclusionRef = input.snapshot
    ? `${input.snapshot.baseSha}^`
    : input.activeSha === input.sha
      ? `${input.activeSha}^`
      : input.activeSha;
  const resolved = await runStageCommand({
    command: 'git',
    args: ['rev-parse', '--verify', '-q', `${exclusionRef}^{commit}`],
    cwd: input.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const commit = resolved.stdout.trim();
  return resolved.exitCode === 0 && commit.length > 0 ? commit : null;
}

/**
 * Whether the target bare repository lacks the incremental bundle's prerequisite commit (for
 * example an empty bare `repo.git` just created by `first-host --prepare`) and therefore needs
 * a full `source.bundle` so `git bundle verify` succeeds on the node.
 */
export async function shouldShipFullSourceBundle(input: {
  config: ReleaseDeployConfig;
  mode: Exclude<DeployMode, 'actions'>;
  sha: string;
  activeSha: string | null;
  snapshot?: { baseSha: string; parentSha: string } | null;
  ssh?: string;
  signal?: AbortSignal;
}): Promise<boolean> {
  const excludeCommit = await resolveBundleExclusionCommit({
    projectRoot: input.config.projectRoot,
    sha: input.sha,
    activeSha: input.activeSha,
    snapshot: input.snapshot ?? null,
  });
  if (excludeCommit === null) return true;
  const repositoryRoot = input.config.project.repositoryRoot;
  if (input.mode === 'local') {
    const existing = await orNullWhenAbsent(() => lstat(repositoryRoot));
    if (!existing?.isDirectory()) return true;
    const probe = await runStageCommand({
      command: 'git',
      args: ['cat-file', '-e', `${excludeCommit}^{commit}`],
      cwd: repositoryRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      signal: input.signal,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    return probe.exitCode !== 0;
  }
  const remote = await targetSsh({
    ssh: input.ssh ?? 'ssh',
    target: input.config.project,
    remote: buildRemoteShellCommand([
      'bash',
      '-c',
      'repo="$1"; commit="$2"; if [ -d "$repo" ] && git -C "$repo" cat-file -e "$commit" 2>/dev/null; then printf "present\\n"; else printf "missing\\n"; fi',
      'target-repo-commit',
      repositoryRoot,
      `${excludeCommit}^{commit}`,
    ]),
  });
  const probe = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: input.config.projectRoot,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    signal: input.signal,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (probe.exitCode !== 0) {
    throw new Error(
      `Target repository inspection failed: ${probe.stderr || probe.stdout}`,
    );
  }
  return probe.stdout.trim() !== 'present';
}

export async function createExactSourceBundle(
  config: ReleaseDeployConfig,
  sha: string,
  activeSha: string | null,
  snapshot: { baseSha: string; parentSha: string } | null = null,
  options?: { fullBundle?: boolean },
): Promise<string> {
  if (activeSha) {
    await assertReleaseMovesForward({
      repositoryRoot: config.projectRoot,
      branch: config.project.branch,
      activeSha: activeSha === sha ? `${activeSha}^` : activeSha,
      targetSha: sha,
    });
  }
  const bundlePath = path.join(config.artifactRoot, 'source.bundle');
  const productRefs: string[] = [];
  if (config.project.productRelease) {
    if (snapshot) throw new Error('product-release-requires-committed-source');
    const { tag } = await readProductReleaseSource({
      repositoryRoot: config.projectRoot,
      sha,
      unit: config.project.productRelease.unit,
    });
    const ref = `refs/tags/${tag}`;
    const tagged = await runStageCommand({
      command: 'git',
      args: ['rev-parse', '--verify', `${ref}^{commit}`],
      cwd: config.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (tagged.exitCode !== 0) throw new Error('product-tag-missing');
    if (tagged.stdout.trim() !== sha) throw new Error('product-tag-source-mismatch');
    productRefs.push(ref);
  }
  /*
   * Snapshot bundles carry the branch base, every synthetic parent after that
   * base, and the target. Excluding active production directly would also
   * exclude an older branch ref that is its ancestor and make the advertised
   * branch impossible to import. The parent of the branch base is the narrow
   * safe boundary when a prior release already populated the target bare repo;
   * a first release (`activeSha === null`), a root base, or an empty target
   * repository ships a complete bundle so `git bundle verify` succeeds.
   */
  const excludeCommit = options?.fullBundle
    ? null
    : await resolveBundleExclusionCommit({
        projectRoot: config.projectRoot,
        sha,
        activeSha,
        snapshot,
      });
  const exclusions = excludeCommit ? [`^${excludeCommit}`] : [];
  await runStageCommand({
    command: 'git',
    args: [
      'bundle',
      'create',
      bundlePath,
      `refs/heads/${config.project.branch}`,
      ...(snapshot ? [`${SNAPSHOT_REF_PREFIX}/${sha}`] : []),
      ...productRefs,
      ...exclusions,
    ],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['bundle', 'verify', bundlePath],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  if (config.project.productRelease) {
    const branch = config.project.branch;
    const branchHead = await bundledRef(
      config.projectRoot,
      bundlePath,
      `refs/heads/${branch}`,
    );
    if (!branchHead) throw new Error(`Source bundle does not contain exact ${branch}`);
    await verifiedBundledProductTag({
      cwd: config.projectRoot,
      bundle: bundlePath,
      branch,
      branchHead,
      sha,
      unit: config.project.productRelease.unit,
    });
  }
  return bundlePath;
}

/**
 * What the node runs to name the serving release: `$1` the current link, `$2` the lineage pointer,
 * `$3` the composition projection, `$4` `composition` or `identity`. Prints `<runtime> <anchor>`.
 */
export function currentReleaseNodeScript(): string {
  return portableNodeScript(
    'target="$1"; pointer="$2"; if [ -L "$target" ]; then runtime=$(basename "$(devkit_resolve_path "$target")"); elif [ ! -e "$target" ]; then exit 0; else echo "current exists but is not a symlink" >&2; exit 2; fi; anchor="$runtime"; if [ -f "$pointer" ]; then pointer_runtime=$(sed -n "1p" "$pointer"); pointer_anchor=$(sed -n "2p" "$pointer"); if [ "$pointer_runtime" = "$runtime" ]; then anchor="$pointer_anchor"; fi; fi; printf "%s %s\\n" "$runtime" "$anchor"; if [ "$4" = "composition" ] && [ -f "$target/.release.json" ]; then bun -e "$3" "$target/.release.json" "$5"; fi',
  );
}
