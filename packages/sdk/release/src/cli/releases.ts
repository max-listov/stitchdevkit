import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  GitShaSchema,
  isGitSha,
  isMissing,
  lstatOrNull,
  parseJsonOrNull,
  readTextOrNull,
  UtcInstantSchema,
} from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { readThisNodeDeploymentFacts } from '../deployment/node-facts.ts';
import { STAGE_OUTPUT_MAX_BYTES } from '../engine/command.ts';
import { ReleaseRetentionMetadataSchema } from '../engine/evidence-schema.ts';
import { getActiveReleaseSha, releaseRunnersRoot } from '../engine/layout.ts';
import { activationIsSettled } from '../engine/metadata.ts';
import { ReleaseLifecycleReceiptSchema } from '../engine/outcome-schema.ts';
import {
  deploymentIdentityOf,
  type ReleaseNodeBindingContext,
  readDeploymentBinding,
} from '../release/project-node-binding.ts';
import {
  readSealedReleaseIdentity,
  rollbackIdentityRefusal,
} from '../release/sealed-identity.ts';
import { askDeploymentNode, type NodeAsk } from '../transports/node-ask.ts';

export const DevkitReleaseEntrySchema = z.strictObject({
  sha: GitShaSchema,
  shortSha: z.string().min(7).max(12),
  version: z.string().min(1).nullable(),
  subject: z.string().nullable(),
  preparedAt: UtcInstantSchema.nullable(),
  activatedAt: UtcInstantSchema.nullable(),
  status: z.enum(['active', 'retained', 'unsettled', 'interrupted']),
  rollbackCapable: z.boolean(),
  rollbackUnavailableReason: z.string().min(1).nullable(),
});
export type DevkitReleaseEntry = z.infer<typeof DevkitReleaseEntrySchema>;

export const DevkitReleasesOutputSchema = z.strictObject({
  schema: z.literal('devkit-releases/v1'),
  projectId: z.string().min(1),
  environment: z.string().min(1).nullable(),
  target: z.string().min(1),
  activeSha: GitShaSchema.nullable(),
  previousRollbackSha: GitShaSchema.nullable(),
  releases: z.array(DevkitReleaseEntrySchema),
});
export type DevkitReleasesOutput = z.infer<typeof DevkitReleasesOutputSchema>;

export const DeploymentReleasesReadSchema = z.strictObject({
  schema: z.literal('deployment-releases-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  activeSha: GitShaSchema.nullable(),
  previousRollbackSha: GitShaSchema.nullable(),
  releases: z.array(DevkitReleaseEntrySchema),
});
export type DeploymentReleasesRead = z.infer<typeof DeploymentReleasesReadSchema>;

const ReleaseSubjectSchema = z.looseObject({
  subject: z.string().optional(),
  preparedAt: UtcInstantSchema.optional(),
  activatedAt: UtcInstantSchema.nullable().optional(),
});

async function readReleaseVersion(
  runtimeRoot: string,
  sha: string,
): Promise<string | null> {
  const receiptText = await readTextOrNull(
    path.join(runtimeRoot, 'state/runtime/receipts', `${sha}.json`),
  );
  if (receiptText === null) return null;
  const parsed = ReleaseLifecycleReceiptSchema.safeParse(parseJsonOrNull(receiptText));
  return parsed.success ? (parsed.data.productRelease?.release.version ?? null) : null;
}

/**
 * Inspect active and retained releases under a single deployment runtime root.
 * Read-only: never writes files or acquires mutating locks.
 */
export async function readLocalDeploymentReleases(runtimeRoot: string): Promise<{
  activeSha: string | null;
  previousRollbackSha: string | null;
  releases: DevkitReleaseEntry[];
}> {
  const resolvedRoot = path.resolve(runtimeRoot);
  const releasesRoot = path.join(resolvedRoot, 'releases');
  const currentLink = path.join(resolvedRoot, 'current');
  const activeSha = await getActiveReleaseSha({ currentLink, releasesRoot }).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  const servingIdentity =
    activeSha === null
      ? null
      : await readSealedReleaseIdentity(path.join(releasesRoot, activeSha))
          // tolerates: legacy or unsealed active release without identity manifest yields null identity.
          .catch(() => null);

  let dirEntries: string[];
  try {
    dirEntries = (await readdir(releasesRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isGitSha(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (isMissing(error)) {
      return { activeSha, previousRollbackSha: null, releases: [] };
    }
    throw error;
  }

  const runnersRoot = releaseRunnersRoot(resolvedRoot);
  const entries: DevkitReleaseEntry[] = [];

  for (const sha of dirEntries) {
    const releaseDir = path.join(releasesRoot, sha);
    const metadataRaw = await readTextOrNull(path.join(releaseDir, '.release.json'));
    const metadataJson = metadataRaw === null ? null : parseJsonOrNull(metadataRaw);
    const retention = ReleaseRetentionMetadataSchema.safeParse(metadataJson);
    const extra = ReleaseSubjectSchema.safeParse(metadataJson);
    const version = await readReleaseVersion(resolvedRoot, sha);

    const isActive = sha === activeSha;
    const settled = retention.success && activationIsSettled(retention.data);
    const status: DevkitReleaseEntry['status'] = !retention.success
      ? 'interrupted'
      : isActive
        ? settled || retention.data.activatedAt !== null
          ? 'active'
          : 'unsettled'
        : 'retained';

    let rollbackCapable = false;
    let rollbackUnavailableReason: string | null = null;
    if (isActive) {
      rollbackUnavailableReason = 'currently active release';
    } else if (!retention.success) {
      rollbackUnavailableReason = 'incomplete candidate (missing .release.json)';
    } else {
      const checksumPath = path.join(runnersRoot, sha, 'checksums.sha256');
      const runnerPresent = (await lstatOrNull(checksumPath))?.isFile() ?? false;
      if (!runnerPresent) {
        rollbackUnavailableReason = 'persisted release runner is missing';
      } else {
        const targetIdentity = await readSealedReleaseIdentity(releaseDir)
          // tolerates: unsealed retained candidate without identity manifest yields null for rollback check.
          .catch(() => null);
        const identityRefusal = rollbackIdentityRefusal({
          targetSha: sha,
          target: targetIdentity,
          serving: servingIdentity,
        });
        if (identityRefusal) {
          rollbackUnavailableReason = identityRefusal;
        } else {
          rollbackCapable = true;
        }
      }
    }

    entries.push(
      DevkitReleaseEntrySchema.parse({
        sha,
        shortSha: sha.slice(0, 7),
        version,
        subject: extra.success ? (extra.data.subject ?? null) : null,
        preparedAt: extra.success ? (extra.data.preparedAt ?? null) : null,
        activatedAt: retention.success
          ? retention.data.activatedAt
          : extra.success
            ? (extra.data.activatedAt ?? null)
            : null,
        status,
        rollbackCapable,
        rollbackUnavailableReason,
      }),
    );
  }

  entries.sort((left, right) => {
    const leftTime = left.activatedAt ?? left.preparedAt ?? '';
    const rightTime = right.activatedAt ?? right.preparedAt ?? '';
    const byTime = rightTime.localeCompare(leftTime);
    if (byTime !== 0) return byTime;
    if (left.status === 'active' && right.status !== 'active') return -1;
    if (right.status === 'active' && left.status !== 'active') return 1;
    return left.sha.localeCompare(right.sha);
  });

  const previousRollbackSha =
    entries.find((entry) => entry.sha !== activeSha && entry.rollbackCapable)?.sha ??
    null;

  return { activeSha, previousRollbackSha, releases: entries };
}

/** Query deployment releases over SSH or local `apps deployment-releases`. */
export async function askNodeDeploymentReleases(input: {
  readonly identity: ReleaseObservationIdentity;
  readonly node: NodeAsk;
  readonly cwd: string;
  readonly ssh?: string;
}): Promise<DeploymentReleasesRead> {
  return askDeploymentNode({
    argv: [
      'apps',
      'deployment-releases',
      input.identity.projectId,
      input.identity.deploymentId,
      input.identity.environment,
      '--json',
    ],
    node: input.node,
    cwd: input.cwd,
    ...(input.ssh ? { ssh: input.ssh } : {}),
    schema: DeploymentReleasesReadSchema,
    maxBytes: STAGE_OUTPUT_MAX_BYTES * 2,
  });
}

/** Read releases for a project deployment (local runtime root or bound node over SSH). */
export async function inspectDeploymentReleases(input: {
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly local?: boolean;
  readonly runtimeRoot?: string;
  readonly node?: ReleaseNodeBindingContext;
  readonly askReleases?: typeof askNodeDeploymentReleases;
}): Promise<DevkitReleasesOutput> {
  const { config } = input;
  const identity = resolveReleaseObservationIdentity(config.project);
  const environment = identity?.environment ?? null;
  const nodeContext = input.node ?? {};

  if (input.runtimeRoot) {
    const read = await readLocalDeploymentReleases(input.runtimeRoot);
    return DevkitReleasesOutputSchema.parse({
      schema: 'devkit-releases/v1',
      projectId: config.project.id,
      environment,
      target: path.resolve(input.runtimeRoot),
      ...read,
    });
  }

  const useLocal = input.local === true || config.transport?.default === 'local';
  if (useLocal) {
    let runtimeRoot: string | undefined;
    if (
      'runtimeRoot' in config.project &&
      typeof config.project.runtimeRoot === 'string'
    ) {
      runtimeRoot = releaseRuntimeRoot({ runtimeRoot: config.project.runtimeRoot });
    } else if (identity) {
      const facts = await readThisNodeDeploymentFacts({
        identity,
        environmentLink: config.project.environmentLink,
        ...(nodeContext.targetRoot !== undefined
          ? { targetRoot: nodeContext.targetRoot }
          : {}),
      });
      runtimeRoot = facts.deploymentRoot;
    }
    if (!runtimeRoot) {
      throw new Error(
        `release-runtime-root-missing: cannot determine local runtime root for ${config.project.id}`,
      );
    }
    const read = await readLocalDeploymentReleases(runtimeRoot);
    return DevkitReleasesOutputSchema.parse({
      schema: 'devkit-releases/v1',
      projectId: config.project.id,
      environment,
      target: 'local',
      ...read,
    });
  }

  const resolvedIdentity = deploymentIdentityOf(config.project);
  const binding = await readDeploymentBinding(resolvedIdentity, nodeContext);
  const nodeAsk: NodeAsk = {
    mode: 'ssh',
    sshHost: binding.node,
    ...(config.project.sshAgent ? { sshAgent: config.project.sshAgent } : {}),
  };
  const answer = await (input.askReleases ?? askNodeDeploymentReleases)({
    identity: resolvedIdentity,
    node: nodeAsk,
    cwd: config.projectRoot,
  });
  return DevkitReleasesOutputSchema.parse({
    schema: 'devkit-releases/v1',
    projectId: config.project.id,
    environment: resolvedIdentity.environment,
    target: binding.node,
    activeSha: answer.activeSha,
    previousRollbackSha: answer.previousRollbackSha,
    releases: answer.releases,
  });
}

/** Render a plain, ANSI-free human table of releases. */
export function formatDevkitReleasesTable(output: DevkitReleasesOutput): string {
  const header = `Releases for ${output.projectId}${output.environment ? ` (${output.environment})` : ''} @ ${output.target}`;
  if (output.releases.length === 0) {
    return `${header}\nNo releases found.\nNext: devkit setup`;
  }
  const rows = output.releases.map((entry) => [
    entry.status,
    entry.shortSha,
    entry.version ?? '-',
    entry.activatedAt ?? entry.preparedAt ?? '-',
    entry.rollbackCapable ? 'yes' : 'no',
    (entry.subject ?? '').slice(0, 60),
  ]);
  const headers = ['STATUS', 'SHA', 'VERSION', 'TIMESTAMP', 'ROLLBACK', 'SUBJECT'];
  const widths = headers.map((title, col) =>
    Math.max(title.length, ...rows.map((row) => (row[col] ?? '').length)),
  );
  const renderRow = (cells: readonly string[]) =>
    cells
      .map((cell, col) => cell.padEnd(widths[col] ?? cell.length))
      .join('  ')
      .trimEnd();
  const lines = [header, '', renderRow(headers), ...rows.map(renderRow)];
  if (output.previousRollbackSha) {
    lines.push(
      '',
      `Previous rollback target: ${output.previousRollbackSha.slice(0, 7)} (run: devkit rollback)`,
    );
  }
  return lines.join('\n');
}

export const DEVKIT_RELEASES_USAGE = [
  'Usage: devkit releases [options]',
  '',
  'List active and retained releases for this project deployment.',
  '',
  'Options:',
  '  --local                Read releases from this machine (local runtime root)',
  '  --runtime-root <dir>   Explicit local runtime root',
  '  -e <env>               Target deployment environment',
  '  --json                 Print structured JSON (devkit-releases/v1)',
].join('\n');

/** Execute `devkit releases [--local] [--runtime-root <dir>] [--json]`. */
export async function runDevkitReleasesCommand(input: {
  readonly config: ReleaseDeployConfig<RepositoryReleaseProject>;
  readonly args: readonly string[];
  readonly node?: ReleaseNodeBindingContext;
  readonly askReleases?: typeof askNodeDeploymentReleases;
  readonly write?: (line: string) => void;
}): Promise<number> {
  const write = input.write ?? console.log;
  let local = false;
  let runtimeRoot: string | undefined;
  let json = false;
  for (let index = 0; index < input.args.length; index += 1) {
    const token = input.args[index];
    if (token === undefined) continue;
    if (token === '--help' || token === '-h') {
      write(DEVKIT_RELEASES_USAGE);
      return 0;
    }
    if (token === '--local') {
      local = true;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--runtime-root') {
      const value = input.args[index + 1];
      if (!value || value.startsWith('-')) {
        throw new Error(
          'releases-args-invalid: --runtime-root requires a directory path',
        );
      }
      runtimeRoot = value;
      index += 1;
    } else {
      throw new Error(`releases-args-invalid: unknown option ${token}`);
    }
  }
  const output = await inspectDeploymentReleases({
    config: input.config,
    local,
    ...(runtimeRoot !== undefined ? { runtimeRoot } : {}),
    ...(input.node ? { node: input.node } : {}),
    ...(input.askReleases ? { askReleases: input.askReleases } : {}),
  });
  write(json ? JSON.stringify(output, null, 2) : formatDevkitReleasesTable(output));
  return 0;
}
