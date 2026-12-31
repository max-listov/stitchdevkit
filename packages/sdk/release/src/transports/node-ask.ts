import { z } from 'zod';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  type DeploymentDirectoriesRead,
  DeploymentDirectoriesReadSchema,
  type DeploymentDirectoryAccount,
} from '../deployment/deployment-directories.ts';
import {
  type DeploymentEvidenceRead,
  DeploymentEvidenceReadSchema,
} from '../deployment/deployment-evidence.ts';
import {
  DEPLOYMENT_TRAFFIC_READ_V2,
  type DeploymentTrafficRead,
  DeploymentTrafficReadSchema,
  type DeploymentTrafficReadSchemaName,
} from '../deployment/deployment-traffic.ts';
import {
  type DeploymentFactsRead,
  DeploymentFactsReadSchema,
} from '../deployment/node-facts.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { parseAppsUnknownOption } from '../foreign-text/apps.ts';
import {
  DeploymentReleaseReadSchema,
  type MainRelease,
} from '../release-history/copy.ts';
import { childFailureText } from './child-failure-text.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import { type SshAgentPolicy, type TargetCommand, targetSsh } from './target-ssh.ts';

/** How a deployment's node is asked: over SSH by the binding's alias, or here. */
export type NodeAsk =
  | { readonly mode: 'ssh'; readonly sshHost: string; readonly sshAgent?: SshAgentPolicy }
  | { readonly mode: 'local' };

/** An evidence document may be a whole attempt archive; its answer is bounded above the stage's. */
const EVIDENCE_ANSWER_MAX_BYTES = 4 * STAGE_OUTPUT_MAX_BYTES;

/**
 * The one form of every question the release machine puts to a node about a deployment:
 * `apps deployment-<subject> <project> <deployment> <environment> [options] --json`, answered by
 * a versioned document. The release machine never names a file of the node.
 */
export function deploymentNodeCommand(input: {
  subject:
    | 'facts'
    | 'traffic'
    | 'evidence'
    | 'attempts'
    | 'superseded'
    | 'release'
    | 'launcher'
    | 'directories';
  identity: ReleaseObservationIdentity;
  options: readonly string[];
}): string[] {
  return [
    'apps',
    `deployment-${input.subject}`,
    input.identity.projectId,
    input.identity.deploymentId,
    input.identity.environment,
    ...input.options,
    '--json',
  ];
}

/** `apps deployment-facts`: the deployment's roots and environment file. */
export function deploymentFactsCommand(input: {
  identity: ReleaseObservationIdentity;
  environmentLink: string;
}): string[] {
  return deploymentNodeCommand({
    subject: 'facts',
    identity: input.identity,
    options: ['--environmentLink', input.environmentLink],
  });
}

/** `apps deployment-traffic`: the node's traffic switch and the deployment's routes through it. */
export function deploymentTrafficCommand(input: {
  identity: ReleaseObservationIdentity;
  schema?: DeploymentTrafficReadSchemaName;
}): string[] {
  return deploymentNodeCommand({
    subject: 'traffic',
    identity: input.identity,
    options: input.schema !== undefined ? ['--trafficSchema', input.schema] : [],
  });
}

/** `apps deployment-evidence`: one evidence document, named by its place in the layout. */
function deploymentEvidenceCommand(input: {
  identity: ReleaseObservationIdentity;
  evidence: string;
  /** An absent document is answered as `null` rather than refused. */
  optional?: boolean;
}): string[] {
  return deploymentNodeCommand({
    subject: 'evidence',
    identity: input.identity,
    options: ['--evidence', input.evidence, ...(input.optional ? ['--optional'] : [])],
  });
}

/**
 * Put one question to a deployment's node and read its versioned answer. Over SSH it goes the way
 * the release itself goes (`targetSsh`, the project's `sshAgent`); a node that is this machine is
 * asked here, with no SSH to itself. A refusal is reported in the node's own words.
 */
export async function askDeploymentNode<T>(input: {
  argv: string[];
  node: NodeAsk;
  cwd: string;
  ssh?: string;
  schema: z.ZodType<T>;
  maxBytes: number;
  /** How long the answer may take; a stage query's bound by default. */
  timeoutMs?: number;
}): Promise<T> {
  const { argv } = input;
  const command: TargetCommand =
    input.node.mode === 'local'
      ? {
          command: argv[0] ?? 'apps',
          args: argv.slice(1),
          descendants: 'terminate-after-leader',
        }
      : await targetSsh({
          ssh: input.ssh ?? 'ssh',
          target: {
            sshHost: input.node.sshHost,
            ...(input.node.sshAgent ? { sshAgent: input.node.sshAgent } : {}),
          },
          remote: buildRemoteShellCommand(argv),
          headless: { connectTimeoutSeconds: 10 },
        });
  const response = await runStageCommand({
    command: command.command,
    args: command.args,
    cwd: input.cwd,
    descendants: command.descendants,
    timeoutMs: input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: input.maxBytes }, exit: 'judge' },
  });
  if (response.exitCode !== 0) {
    const refusal = refusalOf(response.stdout);
    const unknownOption =
      refusal === null && response.exitCode === 2
        ? parseAppsUnknownOption(response.stderr)
        : null;
    const hint =
      input.node.mode === 'ssh' && refusal === null && response.exitCode === 255
        ? ` SSH failed before DevKit ran; check SSH connectivity and authentication to ${input.node.sshHost}.`
        : refusal === null
          ? ' A node whose DevKit predates the command answers it after `devkit update` there.'
          : '';
    throw new NodeUnanswered(
      refusal?.code ?? null,
      `${input.node.mode === 'ssh' ? input.node.sshHost : 'this node'} did not answer ${argv.join(' ')} (exit ${response.exitCode}): ${refusal?.message ?? childFailureText(response.stderr, response.stdout.trim() || 'no output')}.${hint}`,
      unknownOption,
    );
  }
  return input.schema.parse(JSON.parse(response.stdout));
}

/** Ask a deployment's node what only it knows: its roots and its environment file. */
export async function askNodeDeploymentFacts(input: {
  identity: ReleaseObservationIdentity;
  environmentLink: string;
  node: NodeAsk;
  cwd: string;
  ssh?: string;
}): Promise<DeploymentFactsRead> {
  return askDeploymentNode({
    argv: deploymentFactsCommand(input),
    node: input.node,
    cwd: input.cwd,
    ...(input.ssh ? { ssh: input.ssh } : {}),
    schema: DeploymentFactsReadSchema,
    maxBytes: STAGE_OUTPUT_MAX_BYTES,
  });
}

/** Ask a deployment's node for the directories its units ask for and the accounts they run as. */
export async function askNodeDeploymentDirectories(input: {
  identity: ReleaseObservationIdentity;
  capabilities: readonly string[];
  accounts: readonly DeploymentDirectoryAccount[];
  node: NodeAsk;
  cwd: string;
  ssh?: string;
}): Promise<DeploymentDirectoriesRead> {
  return askDeploymentNode({
    argv: deploymentNodeCommand({
      subject: 'directories',
      identity: input.identity,
      options: [
        '--capabilities',
        input.capabilities.join(','),
        '--accounts',
        input.accounts.map(({ user, group }) => `${user}:${group}`).join(','),
      ],
    }),
    node: input.node,
    cwd: input.cwd,
    ...(input.ssh ? { ssh: input.ssh } : {}),
    schema: DeploymentDirectoriesReadSchema,
    maxBytes: STAGE_OUTPUT_MAX_BYTES,
  });
}

/** Ask a deployment's node for its traffic switch and routes, requesting v2 with v1 fallback. */
export async function askNodeDeploymentTraffic(input: {
  identity: ReleaseObservationIdentity;
  node: NodeAsk;
  cwd: string;
  ssh?: string;
}): Promise<DeploymentTrafficRead> {
  const ask = (schema?: DeploymentTrafficReadSchemaName) =>
    askDeploymentNode({
      argv: deploymentTrafficCommand({
        identity: input.identity,
        ...(schema ? { schema } : {}),
      }),
      node: input.node,
      cwd: input.cwd,
      ...(input.ssh ? { ssh: input.ssh } : {}),
      schema: DeploymentTrafficReadSchema,
      maxBytes: STAGE_OUTPUT_MAX_BYTES,
    });
  try {
    return await ask(DEPLOYMENT_TRAFFIC_READ_V2);
  } catch (error) {
    if (
      error instanceof NodeUnanswered &&
      error.refusal === null &&
      error.unknownOption === '--trafficSchema'
    ) {
      return await ask();
    }
    throw error;
  }
}

/** Ask a deployment's node for one evidence document; the answer must be about what was asked. */
export async function askNodeDeploymentEvidence(input: {
  identity: ReleaseObservationIdentity;
  evidence: string;
  optional?: boolean;
  node: NodeAsk;
  cwd: string;
  ssh?: string;
}): Promise<unknown> {
  const answer: DeploymentEvidenceRead = await askDeploymentNode({
    argv: deploymentEvidenceCommand(input),
    node: input.node,
    cwd: input.cwd,
    ...(input.ssh ? { ssh: input.ssh } : {}),
    schema: DeploymentEvidenceReadSchema,
    maxBytes: EVIDENCE_ANSWER_MAX_BYTES,
  });
  const asked = input.identity;
  if (
    answer.evidence !== input.evidence ||
    answer.identity.projectId !== asked.projectId ||
    answer.identity.deploymentId !== asked.deploymentId ||
    answer.identity.environment !== asked.environment
  )
    throw new Error(
      `node-answer-mismatch: asked for ${input.evidence} of ${asked.projectId}/${asked.deploymentId}/${asked.environment}, answered ${answer.evidence} of ${answer.identity.projectId}/${answer.identity.deploymentId}/${answer.identity.environment}`,
    );
  return answer.document;
}

/** Ask a deployment's node for its own record of one release: the main one, of which the asker keeps a copy. */
export async function askNodeDeploymentRelease(input: {
  identity: ReleaseObservationIdentity;
  invocationId: string;
  node: NodeAsk;
  cwd: string;
  timeoutMs?: number;
}): Promise<MainRelease> {
  const { nodeId, release } = await askDeploymentNode({
    argv: deploymentNodeCommand({
      subject: 'release',
      identity: input.identity,
      options: ['--invocationId', input.invocationId],
    }),
    node: input.node,
    cwd: input.cwd,
    schema: DeploymentReleaseReadSchema,
    maxBytes: STAGE_OUTPUT_MAX_BYTES,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  });
  if (release !== null && release.id !== input.invocationId)
    throw new Error(
      `node-answer-mismatch: asked for the release ${input.invocationId}, answered ${release.id}`,
    );
  return { nodeId, release };
}

/**
 * A question the node did not answer. `refusal` is the code the node refused it with
 * (`node-directory-absent`), or null when it answered no refusal at all: a node out of reach, or
 * one whose DevKit has no such command.
 */
export class NodeUnanswered extends ReleaseRefusal {
  constructor(
    readonly refusal: string | null,
    message: string,
    readonly unknownOption: string | null = null,
  ) {
    super('node-unanswered', message);
  }
}

const RefusalSchema = z.object({
  error: z.string().min(1),
  details: z.object({ message: z.string().min(1) }),
});

/** The node's own refusal (`node-profile-missing: …`): its code and its words, not the envelope. */
function refusalOf(stdout: string): { code: string; message: string } | null {
  try {
    const parsed = RefusalSchema.safeParse(JSON.parse(stdout));
    return parsed.success
      ? { code: parsed.data.error, message: parsed.data.details.message }
      : null;
  } catch {
    // tolerates: an answer that is not JSON at all; the caller then reports the node's raw output.
    return null;
  }
}
