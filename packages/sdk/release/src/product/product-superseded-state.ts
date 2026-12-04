import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { GitShaSchema, isMissing, parseJsonOrNull } from '../../../src/index.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import {
  ReleaseAttemptSchema,
  ReleaseLifecycleReceiptSchema,
} from '../engine/outcome-schema.ts';
import { projectWithNodeRuntimeRoot } from '../runner/runner-node-context.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { bindRemoteDeploymentRuntime } from '../transports/repository.ts';
import type { DeployMode } from '../transports/schemas.ts';
import { targetSsh } from '../transports/target-ssh.ts';
import { readProductReleaseRegistryState } from './product-release-registry.ts';
import {
  classifySupersededFacts,
  SUPERSEDED_FACTS_PROJECTION,
  type SupersededDeploymentFacts,
  SupersededDeploymentFactsSchema,
  type SupersededVersionState,
  SupersededVersionStateSchema,
} from './product-superseded-projection.ts';

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readLocalSupersededFacts(input: {
  runtimeRoot: string;
  registryFile: string;
  unitId: string;
  version: string;
  sha: string;
}): Promise<SupersededDeploymentFacts> {
  const { runtimeRoot, registryFile, unitId, version, sha } = input;
  const registryState = await readProductReleaseRegistryState(registryFile);
  let registry: SupersededDeploymentFacts['registry'];
  if (registryState.status === 'unknown') {
    registry = { status: 'error', detail: registryState.reason };
  } else {
    const byVersionEntry = registryState.publications.find(
      (entry) => entry.release.unit.id === unitId && entry.release.version === version,
    );
    const byShaEntry = registryState.publications.find(
      (entry) =>
        entry.release.identity.sha === sha &&
        (entry.release.unit.id !== unitId || entry.release.version !== version),
    );
    const unverifiedSet = new Set(
      registryState.unverifiedTargets
        .filter((entry) => entry.unitId === unitId && entry.version === version)
        .map((entry) => entry.target),
    );
    registry = {
      status: 'ok',
      byVersion: byVersionEntry
        ? {
            sha: byVersionEntry.release.identity.sha,
            verifiedTargets: byVersionEntry.artifacts
              .map((artifact) => artifact.target)
              .filter((target) => !unverifiedSet.has(target)),
            unverifiedTargets: byVersionEntry.artifacts
              .map((artifact) => artifact.target)
              .filter((target) => unverifiedSet.has(target)),
          }
        : null,
      bySha: byShaEntry
        ? { unitId: byShaEntry.release.unit.id, version: byShaEntry.release.version }
        : null,
    };
  }

  let receipt: SupersededDeploymentFacts['receipt'];
  try {
    const raw = await readFile(
      path.join(runtimeRoot, 'state', 'runtime', 'receipts', `${sha}.json`),
      'utf8',
    );
    const parsed = ReleaseLifecycleReceiptSchema.safeParse(JSON.parse(raw));
    receipt = parsed.success
      ? {
          status: 'present',
          schemaVersion: 3,
          receiptStatus: 'verified',
          sha: parsed.data.sha,
        }
      : { status: 'error', detail: 'lifecycle receipt is invalid' };
  } catch (error) {
    receipt = isMissing(error)
      ? { status: 'missing' }
      : { status: 'error', detail: `lifecycle receipt unreadable: ${detailOf(error)}` };
  }

  let active: SupersededDeploymentFacts['active'];
  try {
    const raw = await readFile(
      path.join(runtimeRoot, 'state', 'runtime', 'control', 'active.json'),
      'utf8',
    );
    active = { status: 'present', raw: JSON.parse(raw) };
  } catch (error) {
    active = isMissing(error)
      ? { status: 'missing' }
      : { status: 'error', detail: `active control unreadable: ${detailOf(error)}` };
  }

  const attemptsDir = path.join(runtimeRoot, 'state', 'runtime', 'attempts');
  let attempts: SupersededDeploymentFacts['attempts'];
  try {
    const names = (await readdir(attemptsDir))
      .filter((name) => name.startsWith(`${sha}-`) && name.endsWith('.json'))
      .sort();
    const entries: Extract<
      SupersededDeploymentFacts['attempts'],
      { status: 'ok' }
    >['entries'] = [];
    for (const name of names) {
      try {
        const parsed = ReleaseAttemptSchema.safeParse(
          JSON.parse(await readFile(path.join(attemptsDir, name), 'utf8')),
        );
        if (!parsed.success) {
          entries.push({ status: 'error', detail: `${name} failed schema validation` });
          continue;
        }
        entries.push({
          status: 'ok',
          raw: {
            schemaVersion: parsed.data.schemaVersion,
            attemptId: parsed.data.attemptId,
            sha: parsed.data.sha,
            command: parsed.data.command,
            status: parsed.data.status,
            stage: parsed.data.stage,
            startedAt: parsed.data.startedAt,
            finishedAt: parsed.data.finishedAt,
            failureCount: parsed.data.failureCount,
            recovery: parsed.data.recovery,
            runtimePublication: parsed.data.runtimePublication ?? null,
          },
        });
      } catch (error) {
        entries.push({
          status: 'error',
          detail: `${name} unreadable: ${detailOf(error)}`,
        });
      }
    }
    attempts = { status: 'ok', entries };
  } catch (error) {
    attempts = isMissing(error)
      ? { status: 'missing' }
      : { status: 'error', detail: `attempts directory unreadable: ${detailOf(error)}` };
  }

  return SupersededDeploymentFactsSchema.parse({ registry, receipt, active, attempts });
}

/** Inspect local deployment state directly on disk. */
export async function inspectLocalSupersededVersion(input: {
  runtimeRoot: string;
  registryFile: string;
  unitId: string;
  version: string;
  sha: string;
}): Promise<SupersededVersionState> {
  try {
    const sha = GitShaSchema.parse(input.sha);
    const facts = await readLocalSupersededFacts({ ...input, sha });
    return SupersededVersionStateSchema.parse(
      classifySupersededFacts(facts, {
        unitId: input.unitId,
        version: input.version,
        sha,
      }),
    );
  } catch (error) {
    return { status: 'unknown', detail: `local inspection failed: ${detailOf(error)}` };
  }
}

/** Inspect remote deployment state in one bounded SSH round trip with compact JSON projection. */
export async function inspectRemoteSupersededVersion(input: {
  config: ReleaseDeployConfig;
  runtimeRoot: string;
  registryFile: string;
  unitId: string;
  version: string;
  sha: string;
  ssh?: string;
}): Promise<SupersededVersionState> {
  try {
    const sha = GitShaSchema.parse(input.sha);
    const remote = await targetSsh({
      ssh: input.ssh ?? 'ssh',
      target: input.config.project,
      remote: buildRemoteShellCommand([
        'bun',
        '-e',
        SUPERSEDED_FACTS_PROJECTION,
        input.runtimeRoot,
        input.registryFile,
        input.unitId,
        input.version,
        sha,
      ]),
    });
    const outcome = await runStageCommand({
      command: remote.command,
      args: remote.args,
      cwd: input.config.projectRoot,
      descendants: remote.descendants,
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (outcome.exitCode !== 0) {
      return {
        status: 'unknown',
        detail: `remote inspection exited ${outcome.exitCode ?? 'null'}: ${outcome.stderr.trim() || 'no stderr'}`,
      };
    }
    const parsed = SupersededDeploymentFactsSchema.safeParse(
      parseJsonOrNull(outcome.stdout),
    );
    if (!parsed.success) {
      return {
        status: 'unknown',
        detail: 'remote inspection returned invalid projection',
      };
    }
    return SupersededVersionStateSchema.parse(
      classifySupersededFacts(parsed.data, {
        unitId: input.unitId,
        version: input.version,
        sha,
      }),
    );
  } catch (error) {
    return { status: 'unknown', detail: `remote inspection failed: ${detailOf(error)}` };
  }
}

/**
 * Inspect whether `unitId@version` (`sha`) failed before serving on the deployment targeted by
 * `config` and `mode`, resolving an omitted `runtimeRoot` from node placement when needed.
 */
export async function inspectSupersededProductVersion(input: {
  config: ReleaseDeployConfig;
  mode: DeployMode;
  unitId: string;
  version: string;
  sha: string;
  ssh?: string;
}): Promise<SupersededVersionState> {
  if (input.mode === 'actions') {
    return {
      status: 'unknown',
      detail: 'hosted actions transport does not inspect the target deployment',
    };
  }
  const product = input.config.project.productRelease;
  if (!product) {
    return { status: 'unknown', detail: 'project declares no productRelease' };
  }
  if (input.mode === 'local') {
    try {
      const project = await projectWithNodeRuntimeRoot(input.config.project);
      if (!project.runtimeRoot) {
        return {
          status: 'unknown',
          detail: 'local deployment runtime root is not configured',
        };
      }
      return await inspectLocalSupersededVersion({
        runtimeRoot: project.runtimeRoot,
        registryFile: product.registryFile,
        unitId: input.unitId,
        version: input.version,
        sha: input.sha,
      });
    } catch (error) {
      return {
        status: 'unknown',
        detail: `local deployment runtime root unavailable: ${detailOf(error)}`,
      };
    }
  }
  const ssh = input.ssh ?? 'ssh';
  try {
    const bound = await bindRemoteDeploymentRuntime(input.config, ssh);
    const runtimeRoot = bound.project.runtimeRoot;
    if (!runtimeRoot) {
      return {
        status: 'unknown',
        detail: 'remote deployment runtime root is not assigned',
      };
    }
    return await inspectRemoteSupersededVersion({
      config: bound,
      runtimeRoot,
      registryFile: product.registryFile,
      unitId: input.unitId,
      version: input.version,
      sha: input.sha,
      ssh,
    });
  } catch (error) {
    return {
      status: 'unknown',
      detail: `remote deployment runtime root unavailable: ${detailOf(error)}`,
    };
  }
}
