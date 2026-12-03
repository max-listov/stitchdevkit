import { inspectNativeArtifact } from 'stitchkit/files/packaging';
import { MAX_CONSUMER_RECEIPT_BYTES } from '../../../src/accountability/receipt-read.ts';
import {
  CONSUMER_RECEIPT_PATH,
  ConsumerReceiptSchema,
} from '../../../src/accountability/schemas.ts';
import {
  type ConsumerArchiveRequirement,
  consumerArchiveRequirement,
  readConsumerArchiveFromOrigin,
} from '../../../src/consumer-archive-origin.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { runStageCommand, STAGE_QUERY_TIMEOUT_MS } from '../engine/command.ts';
import { readGitText } from '../system/repository-path.ts';
import { buildRemoteShellCommand } from './remote-shell.ts';
import type { DeployMode } from './schemas.ts';
import { TargetOriginProbeSchema } from './target-origin-probe-contract.ts';
import { targetSsh } from './target-ssh.ts';

async function readRequirement(projectRoot: string, sha: string) {
  const raw = await readGitText({
    projectRoot,
    sha,
    pathname: CONSUMER_RECEIPT_PATH,
    maxBytes: MAX_CONSUMER_RECEIPT_BYTES,
  });
  if (raw === null) return null;
  const parsed = ConsumerReceiptSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success)
    throw new Error(`devkit-receipt-invalid: ${CONSUMER_RECEIPT_PATH} at ${sha}`);
  return consumerArchiveRequirement(projectRoot, parsed.data).requirement;
}

async function compileOriginProbe(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [Bun.resolveSync('./target-origin-probe-cli.js', import.meta.dir)],
    target: 'bun',
    minify: true,
  });
  if (!result.success)
    throw new AggregateError(result.logs, 'Origin reader build failed');
  const [executable] = result.outputs;
  if (result.outputs.length !== 1 || executable?.kind !== 'entry-point')
    throw new Error('origin reader is not a standalone program');
  const program = new Uint8Array(await executable.arrayBuffer());
  if (inspectNativeArtifact(program) !== 'no-loader')
    throw new Error('origin reader requires an external native program');
  return new TextDecoder().decode(program);
}

let originProbeProgram: Promise<string> | undefined;

/** An installed target can execute the same reader while each invocation reads fresh origin state. */
async function remoteOriginProbe(input: {
  config: ReleaseDeployConfig;
  ssh: string;
  requirement: ConsumerArchiveRequirement;
}) {
  const { config, ssh, requirement } = input;
  originProbeProgram ??= compileOriginProbe().catch((cause: unknown) => {
    originProbeProgram = undefined;
    throw cause;
  });
  const program = await originProbeProgram;
  const remote = await targetSsh({
    ssh,
    target: config.project,
    remote: buildRemoteShellCommand([
      'bun',
      '--no-install',
      'run',
      '-',
      requirement.version,
      requirement.recordDigest,
      requirement.archiveName,
    ]),
  });
  const answer = await runStageCommand({
    command: remote.command,
    args: remote.args,
    cwd: config.projectRoot,
    stdin: program,
    descendants: remote.descendants,
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: 16_384 }, exit: 'require-zero' },
  });
  const probe = TargetOriginProbeSchema.parse(parseJsonOrNull(answer.stdout));
  if (probe.status === 'refused') throw new Error(probe.reason);
}

/** Called before naming and before sending sources, never for a delivered artifact. */
export async function assertTargetReleaseOrigin(input: {
  config: ReleaseDeployConfig;
  mode: Exclude<DeployMode, 'actions'>;
  sha: string;
  ssh?: string;
}): Promise<void> {
  const requirement = await readRequirement(input.config.projectRoot, input.sha);
  if (requirement === null) return;
  const target = input.mode === 'local' ? 'this node' : input.config.project.sshHost;
  try {
    if (input.mode === 'local') await readConsumerArchiveFromOrigin(requirement);
    else
      await remoteOriginProbe({
        config: input.config,
        ssh: input.ssh ?? 'ssh',
        requirement,
      });
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `release-target-origin-unavailable: ${target} cannot restore DevKit ${requirement.version}: ${reason}. Check this node's configured signed origin and synchronize the exact release there, then retry.`,
      { cause },
    );
  }
}
