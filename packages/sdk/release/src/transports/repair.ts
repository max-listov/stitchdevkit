import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { operatorLine } from '../engine/command-output.ts';
import { DEPLOY_LOCK_NAME } from '../engine/layout.ts';
import { assertReleaseMovesForward } from '../product/production-forwardness.ts';
import {
  type ProductionIdentity,
  ProductionLineageReceiptSchema,
  productionLineagePaths,
} from '../product/production-lineage.ts';
import { portableNodeScript } from './portable-userland.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import {
  resolveLocalProductionIdentity,
  resolveProductionIdentity,
} from './repository.ts';
import { resolveReleaseSource } from './snapshot.ts';
import { targetScp, targetSsh } from './target-ssh.ts';

interface MaintenanceExecutables {
  ssh?: string;
  scp?: string;
  bash?: string;
}

async function productionIdentity(
  config: ReleaseDeployConfig,
  mode: 'direct' | 'local',
  executables?: MaintenanceExecutables,
): Promise<ProductionIdentity | null> {
  return mode === 'local'
    ? resolveLocalProductionIdentity(config)
    : resolveProductionIdentity(config, executables?.ssh);
}

async function assertCommit(root: string, role: string, sha: string): Promise<string> {
  const parsed = GitShaSchema.parse(sha);
  const commit = await runStageCommand({
    command: 'git',
    args: ['cat-file', '-e', `${parsed}^{commit}`],
    cwd: root,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (commit.exitCode !== 0) throw new Error(`${role} commit is unavailable: ${parsed}`);
  return parsed;
}

async function treeOid(root: string, sha: string): Promise<string> {
  return GitShaSchema.parse(
    (
      await runStageCommand({
        command: 'git',
        args: ['rev-parse', `${sha}^{tree}`],
        cwd: root,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout,
  );
}

async function createHistoryBundle(
  config: ReleaseDeployConfig,
  bundlePath: string,
): Promise<void> {
  await runStageCommand({
    command: 'git',
    args: ['bundle', 'create', bundlePath, `refs/heads/${config.project.branch}`],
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
}

/** The node script guarding history maintenance; positional arguments as `runMaintenanceScript` passes them. */
export function identityGuardScript(): string {
  return portableNodeScript(
    [
      'set -euo pipefail',
      'repository="$1"',
      'runtime_root="$2"',
      'bundle="$3"',
      'branch="$4"',
      'expected_runtime="$5"',
      'expected_anchor="$6"',
      'current="$runtime_root/current"',
      'pointer="$runtime_root/state/runtime/lineage/current"',
      `lock_file="$runtime_root/${DEPLOY_LOCK_NAME}"`,
      'mkdir -p "$(dirname "$lock_file")"',
      'exec 9>"$lock_file"',
      'devkit_lock_descriptor "$7"',
      'runtime=""',
      'if [ -L "$current" ]; then runtime=$(basename "$(devkit_resolve_path "$current")"); elif [ -e "$current" ]; then echo "current exists but is not a symlink" >&2; exit 2; fi',
      'anchor="$runtime"',
      'if [ -n "$runtime" ] && [ -f "$pointer" ]; then pointer_runtime=$(sed -n "1p" "$pointer"); pointer_anchor=$(sed -n "2p" "$pointer"); if [ "$pointer_runtime" = "$runtime" ]; then anchor="$pointer_anchor"; fi; fi',
      '[ "$runtime" = "$expected_runtime" ] || { echo "active runtime changed during history maintenance" >&2; exit 3; }',
      '[ "$anchor" = "$expected_anchor" ] || { echo "trusted lineage changed during history maintenance" >&2; exit 4; }',
      'git -C "$repository" bundle verify "$bundle"',
      'git -C "$repository" fetch --force "$bundle" "refs/heads/$branch:refs/heads/$branch"',
      'git -C "$repository" rev-parse "refs/heads/$branch"',
    ].join('\n'),
  );
}

/** The node script that re-anchors lineage; positional arguments as `runMaintenanceScript` passes them. */
export function reanchorScript(): string {
  return portableNodeScript(
    [
      'set -euo pipefail',
      'repository="$1"',
      'runtime_root="$2"',
      'bundle="$3"',
      'receipt_source="$4"',
      'receipt_sha="$5"',
      'receipt_target="$6"',
      'branch="$7"',
      'runtime_expected="$8"',
      'anchor_expected="$9"',
      'shift 9',
      'replacement="$1"',
      'target="$2"',
      'expected_tree="$3"',
      'lock_wait="$4"',
      'current="$runtime_root/current"',
      'pointer="$runtime_root/state/runtime/lineage/current"',
      `lock_file="$runtime_root/${DEPLOY_LOCK_NAME}"`,
      'staging_ref="refs/devkit/reanchor/staging-$replacement"',
      'mkdir -p "$(dirname "$lock_file")"',
      'exec 9>"$lock_file"',
      'devkit_lock_descriptor "$lock_wait"',
      'runtime=$(basename "$(devkit_resolve_path "$current")")',
      'anchor="$runtime"',
      'if [ -f "$pointer" ]; then pointer_runtime=$(sed -n "1p" "$pointer"); pointer_anchor=$(sed -n "2p" "$pointer"); if [ "$pointer_runtime" = "$runtime" ]; then anchor="$pointer_anchor"; fi; fi',
      '[ "$runtime" = "$runtime_expected" ] || { echo "active runtime changed during re-anchor" >&2; exit 3; }',
      '[ "$anchor" = "$anchor_expected" ] || { echo "trusted lineage changed during re-anchor" >&2; exit 4; }',
      '[ "$(devkit_sha256 "$receipt_source" | awk "{print \\$1}")" = "$receipt_sha" ] || { echo "lineage receipt checksum mismatch" >&2; exit 5; }',
      'git -C "$repository" bundle verify "$bundle"',
      'git -C "$repository" fetch --force "$bundle" "refs/heads/$branch:$staging_ref"',
      '[ "$(git -C "$repository" rev-parse "$staging_ref")" = "$target" ] || { echo "re-anchor target mismatch" >&2; exit 6; }',
      '[ "$(git -C "$repository" rev-parse "$anchor_expected^{tree}")" = "$expected_tree" ] || { echo "active tree changed" >&2; exit 7; }',
      '[ "$(git -C "$repository" rev-parse "$replacement^{tree}")" = "$expected_tree" ] || { echo "replacement tree differs" >&2; exit 8; }',
      'git -C "$repository" merge-base --is-ancestor "$replacement" "$staging_ref"',
      'mkdir -p "$(dirname "$receipt_target")" "$(dirname "$pointer")"',
      'if [ -e "$receipt_target" ]; then cmp -s "$receipt_source" "$receipt_target" || { echo "lineage receipt collision" >&2; exit 9; }; else receipt_tmp="$receipt_target.tmp.$$"; install -m 0640 "$receipt_source" "$receipt_tmp"; mv "$receipt_tmp" "$receipt_target"; fi',
      'git -C "$repository" fetch --force "$bundle" "refs/heads/$branch:refs/heads/$branch"',
      'pointer_tmp="$pointer.tmp.$$"',
      'printf "%s\\n%s\\n" "$runtime" "$replacement" > "$pointer_tmp"',
      'chmod 0640 "$pointer_tmp"',
      'mv "$pointer_tmp" "$pointer"',
      'git -C "$repository" update-ref -d "$staging_ref"',
      'git -C "$repository" rev-parse "refs/heads/$branch"',
    ].join('\n'),
  );
}

async function runMaintenanceScript(input: {
  config: ReleaseDeployConfig;
  mode: 'direct' | 'local';
  script: string;
  args: string[];
  files: string[];
  executables?: MaintenanceExecutables;
}): Promise<string> {
  if (input.mode === 'local') {
    return (
      await runStageCommand({
        command: input.executables?.bash ?? 'bash',
        args: ['-c', input.script, 'history-maintenance', ...input.args],
        cwd: input.config.projectRoot,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
  }
  const ssh = input.executables?.ssh ?? 'ssh';
  const scp = input.executables?.scp ?? 'scp';
  const remoteRoot = `/tmp/devkit-history-${process.pid}-${Date.now()}`;
  const target = input.config.project;
  const staging = await targetSsh({
    ssh,
    target,
    remote: buildRemoteShellCommand(['install', '-d', '-m', '700', remoteRoot]),
  });
  await runStageCommand({
    command: staging.command,
    args: staging.args,
    cwd: input.config.projectRoot,
    descendants: staging.descendants,
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  try {
    const transfer = await targetScp({
      scp,
      target,
      sources: input.files,
      destination: `${remoteRoot}/`,
    });
    await runStageCommand({
      command: transfer.command,
      args: transfer.args,
      cwd: input.config.projectRoot,
      descendants: transfer.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const remoteArgs = input.args.map((argument) => {
      const matched = input.files.find((file) => file === argument);
      return matched ? path.join(remoteRoot, path.basename(matched)) : argument;
    });
    const run = await targetSsh({
      ssh,
      target,
      remote: buildRemoteShellCommand([
        'bash',
        '-c',
        input.script,
        'history-maintenance',
        ...remoteArgs,
      ]),
    });
    return (
      await runStageCommand({
        command: run.command,
        args: run.args,
        cwd: input.config.projectRoot,
        descendants: run.descendants,
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
      })
    ).stdout;
  } finally {
    const remove = await targetSsh({
      ssh,
      target,
      remote: buildRemoteShellCommand(['rm', '-rf', remoteRoot]),
    });
    await runStageCommand({
      command: remove.command,
      args: remove.args,
      cwd: input.config.projectRoot,
      descendants: remove.descendants,
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
}

export async function repairProjectHistory(
  config: ReleaseDeployConfig,
  mode: 'direct' | 'local',
  executables?: MaintenanceExecutables,
): Promise<{ branch: string; sha: string; originAligned: boolean }> {
  const source = await resolveReleaseSource(config, {
    dirty: false,
    activeProductionSha: null,
  });
  const identity = await productionIdentity(config, mode, executables);
  if (identity) {
    try {
      await assertReleaseMovesForward({
        repositoryRoot: config.projectRoot,
        branch: config.project.branch,
        activeSha: identity.lineageAnchorSha,
        targetSha: source.sha,
      });
    } catch (error) {
      const sameTree =
        (await treeOid(config.projectRoot, identity.lineageAnchorSha)) ===
        (await treeOid(config.projectRoot, source.sha));
      throw new Error(
        sameTree
          ? `Active production SHA has been rewritten. History repair is not applicable after activation; use --reanchor-equivalent-history ${identity.lineageAnchorSha}:${source.sha} or create a forward commit.`
          : 'Active production history would be abandoned. History repair is not applicable after activation; create a forward commit.',
        { cause: error },
      );
    }
  }
  const branch = config.project.branch;
  const bundlePath = path.join(config.artifactRoot, 'history.bundle');
  await mkdir(config.artifactRoot, { recursive: true });
  await createHistoryBundle(config, bundlePath);
  const output = await runMaintenanceScript({
    config,
    mode,
    script: identityGuardScript(),
    args: [
      config.project.repositoryRoot,
      releaseRuntimeRoot(config.project),
      bundlePath,
      branch,
      identity?.runtimeSha ?? '',
      identity?.lineageAnchorSha ?? '',
      String(config.project.lockWaitSeconds),
    ],
    files: [bundlePath],
    executables,
  });
  const realignedSha = output.trim().split('\n').at(-1) ?? '';
  if (realignedSha !== source.sha) {
    throw new Error(
      `History repair realigned to ${realignedSha}, expected ${source.sha}`,
    );
  }
  const branchRef = `refs/heads/${branch}`;
  const origin = await runStageCommand({
    command: 'git',
    args: ['ls-remote', 'origin', branchRef],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  const originSha = origin.exitCode === 0 ? origin.stdout.trim().split(/\s+/u)[0] : null;
  const originAligned = originSha === source.sha;
  if (!originAligned) {
    console.warn(
      `⚠ origin/${branch} is ${originSha ? originSha.slice(0, 7) : 'unreadable'}, not ${source.sha.slice(0, 7)} — publish the rewrite with: git push --force-with-lease origin ${branch}`,
    );
  }
  operatorLine(`✓ production mirror realigned: ${branch} → ${source.sha.slice(0, 7)}`);
  return { branch, sha: source.sha, originAligned };
}

export async function reanchorEquivalentProductionHistory(
  config: ReleaseDeployConfig,
  mode: 'direct' | 'local',
  request: { oldSha: string; replacementSha: string },
  executables?: MaintenanceExecutables,
): Promise<{ runtimeSha: string; lineageAnchorSha: string; receiptPath: string }> {
  const source = await resolveReleaseSource(config, {
    dirty: false,
    activeProductionSha: null,
  });
  const identity = await productionIdentity(config, mode, executables);
  if (!identity)
    throw new Error('Equivalent-history re-anchor requires active production');
  const oldSha = await assertCommit(config.projectRoot, 'Old lineage', request.oldSha);
  const replacementSha = await assertCommit(
    config.projectRoot,
    'Replacement lineage',
    request.replacementSha,
  );
  if (identity.lineageAnchorSha !== oldSha) {
    throw new Error(
      `Re-anchor old SHA is not the trusted production anchor: expected ${identity.lineageAnchorSha}, received ${oldSha}`,
    );
  }
  const [oldTree, replacementTree] = await Promise.all([
    treeOid(config.projectRoot, oldSha),
    treeOid(config.projectRoot, replacementSha),
  ]);
  if (oldTree !== replacementTree) {
    throw new Error('Equivalent-history re-anchor refused: commit trees differ');
  }
  const replacementOnTarget = await runStageCommand({
    command: 'git',
    args: ['merge-base', '--is-ancestor', replacementSha, source.sha],
    cwd: config.projectRoot,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (replacementOnTarget.exitCode !== 0) {
    throw new Error('Equivalent-history replacement is not in target branch history');
  }
  await mkdir(config.artifactRoot, { recursive: true });
  const bundlePath = path.join(config.artifactRoot, 'history.bundle');
  await createHistoryBundle(config, bundlePath);
  const createdAt = new Date().toISOString();
  const receipt = ProductionLineageReceiptSchema.parse({
    schemaVersion: 1,
    runtimeSha: identity.runtimeSha,
    previousAnchorSha: oldSha,
    lineageAnchorSha: replacementSha,
    treeOid: oldTree,
    targetSha: source.sha,
    branch: config.project.branch,
    createdAt,
  });
  const receiptSource = path.join(config.artifactRoot, 'lineage-receipt.json');
  await Bun.write(receiptSource, `${canonicalJson(receipt)}\n`);
  const receiptTarget = path.join(
    productionLineagePaths(releaseRuntimeRoot(config.project)).receipts,
    `${createdAt.replaceAll(':', '-')}-${replacementSha}.json`,
  );
  const output = await runMaintenanceScript({
    config,
    mode,
    script: reanchorScript(),
    args: [
      config.project.repositoryRoot,
      releaseRuntimeRoot(config.project),
      bundlePath,
      receiptSource,
      await fileSha256(receiptSource),
      receiptTarget,
      config.project.branch,
      identity.runtimeSha,
      oldSha,
      replacementSha,
      source.sha,
      oldTree,
      String(config.project.lockWaitSeconds),
    ],
    files: [bundlePath, receiptSource],
    executables,
  });
  const realignedSha = output.trim().split('\n').at(-1) ?? '';
  if (realignedSha !== source.sha) {
    throw new Error(`Equivalent-history re-anchor moved mirror to ${realignedSha}`);
  }
  operatorLine(
    `✓ production lineage re-anchored: runtime ${identity.runtimeSha.slice(0, 7)} → history ${replacementSha.slice(0, 7)}`,
  );
  return {
    runtimeSha: identity.runtimeSha,
    lineageAnchorSha: replacementSha,
    receiptPath: receiptTarget,
  };
}
