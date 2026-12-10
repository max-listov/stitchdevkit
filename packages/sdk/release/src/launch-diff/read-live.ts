import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';
import type { NodeAsk } from '../transports/node-ask.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import { type TargetCommand, targetSsh } from '../transports/target-ssh.ts';
import type { LaunchDefinition } from './contract.ts';
import type { LaunchPathContext } from './normalize-paths.ts';
import { parseSystemdLaunchDefinition } from './systemd-parse.ts';

/** Read-only systemd properties queried via `systemctl show`. */
export const SYSTEMD_LAUNCH_SHOW_PROPERTIES: readonly string[] = [
  'Id',
  'LoadState',
  'FragmentPath',
  'ExecStart',
  'WorkingDirectory',
  'TimeoutStopUSec',
  'MemoryMax',
  'Restart',
  'RestartUSec',
  'RestartSteps',
  'RestartMaxDelayUSec',
  'StartLimitIntervalUSec',
  'StartLimitBurst',
  'StandardOutput',
  'StandardError',
  'LogNamespace',
  'Environment',
  'EnvironmentFiles',
];

export interface LiveSystemdUnitRequest {
  readonly processName: string;
  readonly unit: string;
}

export interface LiveSystemdReadResult {
  readonly definitions: LaunchDefinition[];
  readonly unreadable: Map<
    string,
    { readonly unit: string | null; readonly reason: string }
  >;
}

export interface ReadLiveSystemdOptions {
  readonly units: readonly LiveSystemdUnitRequest[];
  readonly node: NodeAsk;
  readonly cwd: string;
  readonly pathContext?: LaunchPathContext | undefined;
  readonly capture?: StageCapture | undefined;
  readonly ssh?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

function summarizeOutput(stdout: string, stderr: string): string {
  const detail = stderr.trim() || stdout.trim();
  return detail === '' ? '' : `: ${detail.slice(0, 240)}`;
}

async function runReadOnlySystemctl(input: {
  readonly argv: readonly string[];
  readonly node: NodeAsk;
  readonly cwd: string;
  readonly capture: StageCapture;
  readonly ssh?: string | undefined;
  readonly timeoutMs: number;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  if (input.node.mode === 'local') {
    const [command = 'systemctl', ...args] = input.argv;
    return input.capture({
      command,
      args,
      cwd: input.cwd,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: input.timeoutMs,
      env: { PATH: Bun.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  }

  const remoteCommand: TargetCommand = await targetSsh({
    ssh: input.ssh ?? 'ssh',
    target: {
      sshHost: input.node.sshHost,
      ...(input.node.sshAgent ? { sshAgent: input.node.sshAgent } : {}),
    },
    remote: buildRemoteShellCommand(['env', 'LC_ALL=C', 'TZ=UTC', ...input.argv]),
    headless: { connectTimeoutSeconds: 10 },
  });
  return input.capture({
    command: remoteCommand.command,
    args: remoteCommand.args,
    cwd: input.cwd,
    descendants: remoteCommand.descendants,
    timeoutMs: input.timeoutMs,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
}

/**
 * Query live systemd unit definitions on a local or SSH-reachable node using strictly read-only
 * `systemctl show` and `systemctl cat` commands. Performs zero writes on the node and never opens
 * or reads any `EnvironmentFile`.
 */
export async function readLiveSystemdLaunchUnits(
  input: ReadLiveSystemdOptions,
): Promise<LiveSystemdReadResult> {
  const capture = input.capture ?? runStageCommand;
  const timeoutMs = input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS;
  const definitions: LaunchDefinition[] = [];
  const unreadable = new Map<
    string,
    { readonly unit: string | null; readonly reason: string }
  >();

  for (const entry of input.units) {
    const showArgs = [
      'systemctl',
      'show',
      '--no-pager',
      ...SYSTEMD_LAUNCH_SHOW_PROPERTIES.map((name) => `--property=${name}`),
      '--',
      entry.unit,
    ];
    let showResult: { exitCode: number; stdout: string; stderr: string };
    try {
      showResult = await runReadOnlySystemctl({
        argv: showArgs,
        node: input.node,
        cwd: input.cwd,
        capture,
        ...(input.ssh ? { ssh: input.ssh } : {}),
        timeoutMs,
      });
    } catch (error) {
      unreadable.set(entry.processName, {
        unit: entry.unit,
        reason: `unable to query systemd unit ${entry.unit}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    if (showResult.exitCode !== 0) {
      unreadable.set(entry.processName, {
        unit: entry.unit,
        reason: `systemctl show failed for ${entry.unit} (exit ${showResult.exitCode})${summarizeOutput(showResult.stdout, showResult.stderr)}`,
      });
      continue;
    }

    const properties = parseProperties(showResult.stdout);
    const loadState = scalarProperty(properties, 'LoadState');
    if (loadState === 'not-found') {
      continue;
    }
    if (loadState !== 'loaded') {
      unreadable.set(entry.processName, {
        unit: entry.unit,
        reason: `systemd unit ${entry.unit} is not readable (LoadState=${loadState ?? 'missing'})`,
      });
      continue;
    }

    let catResult: { exitCode: number; stdout: string; stderr: string };
    try {
      catResult = await runReadOnlySystemctl({
        argv: ['systemctl', 'cat', '--no-pager', '--', entry.unit],
        node: input.node,
        cwd: input.cwd,
        capture,
        ...(input.ssh ? { ssh: input.ssh } : {}),
        timeoutMs,
      });
    } catch (error) {
      unreadable.set(entry.processName, {
        unit: entry.unit,
        reason: `unable to read unit file for ${entry.unit}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    if (catResult.exitCode !== 0) {
      unreadable.set(entry.processName, {
        unit: entry.unit,
        reason: `systemctl cat failed for ${entry.unit} (exit ${catResult.exitCode})${summarizeOutput(catResult.stdout, catResult.stderr)}`,
      });
      continue;
    }

    const parsed = parseSystemdLaunchDefinition({
      processName: entry.processName,
      unit: entry.unit,
      showStdout: showResult.stdout,
      unitText: catResult.stdout,
      pathContext: input.pathContext,
    });
    if (parsed.status === 'found') {
      definitions.push(parsed.definition);
    } else if (parsed.status === 'unknown') {
      unreadable.set(entry.processName, {
        unit: entry.unit,
        reason: parsed.reason,
      });
    }
  }

  return { definitions, unreadable };
}
