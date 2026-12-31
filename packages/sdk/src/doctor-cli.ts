#!/usr/bin/env -S bun --no-env-file

import {
  describeBacklogClassification,
  inspectBacklogClassification,
} from '../quality/src/backlog-classification.ts';
import {
  describeReleaseHosts,
  inspectReleaseHosts,
} from '../release/src/node/release-hosts.ts';
import {
  describeUnnamedProcesses,
  findUnnamedProcesses,
} from '../release/src/process/unnamed-processes.ts';
import { doctorConsumer } from './doctor.ts';
import { describeRunQueueScripts, inspectRunQueueScripts } from './doctor-run-queue.ts';

const USAGE = [
  'Usage:',
  '  devkit doctor [consumer-root] [--json] [--suite <manifest-path>]',
  '  devkit doctor --backlogs <project-root...> [--json]',
  '  devkit doctor --run-queue <project-root...> [--json]',
  '  devkit doctor --processes [--json]',
  '  devkit doctor --release-hosts [--json]',
  '  devkit doctor --help',
].join('\n');

export interface DoctorCliOutput {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

/** Run `devkit doctor` and return the process exit code without terminating the host process. */
export async function runDoctorCli(
  args: readonly string[],
  output: DoctorCliOutput = {},
): Promise<number> {
  const stdout = output.stdout ?? ((line: string) => console.log(line));
  if (args.includes('--help') || args.includes('-h')) {
    stdout(USAGE);
    return 0;
  }
  if (args[0] === '--backlogs') {
    const roots = args.slice(1).filter((argument) => argument !== '--json');
    if (roots.length === 0 || roots.some((root) => root.startsWith('--')))
      throw new Error('Usage: devkit doctor --backlogs <project-root...> [--json]');
    const result = await inspectBacklogClassification(roots);
    stdout(
      args.includes('--json')
        ? JSON.stringify(result, null, 2)
        : describeBacklogClassification(result),
    );
    return result.projects.some((project) => project.status === 'unavailable') ? 1 : 0;
  }
  if (args[0] === '--processes') {
    if (args.slice(1).some((argument) => argument !== '--json'))
      throw new Error('Usage: devkit doctor --processes [--json]');
    const found = await findUnnamedProcesses();
    stdout(
      args.includes('--json')
        ? JSON.stringify(found, null, 2)
        : describeUnnamedProcesses(found),
    );
    return found !== null && found.processes.length > 0 ? 1 : 0;
  }
  if (args[0] === '--release-hosts') {
    if (args.slice(1).some((argument) => argument !== '--json'))
      throw new Error('Usage: devkit doctor --release-hosts [--json]');
    const found = await inspectReleaseHosts();
    stdout(
      args.includes('--json')
        ? JSON.stringify(found, null, 2)
        : describeReleaseHosts(found),
    );
    return found.hosts.some(
      ({ entry }) => entry === 'agent-only' || entry === 'unreachable',
    )
      ? 1
      : 0;
  }
  if (args[0] === '--run-queue') {
    const roots = args.slice(1).filter((argument) => argument !== '--json');
    if (roots.length === 0 || roots.some((root) => root.startsWith('--')))
      throw new Error('Usage: devkit doctor --run-queue <project-root...> [--json]');
    const result = await inspectRunQueueScripts(roots);
    stdout(
      args.includes('--json')
        ? JSON.stringify(result, null, 2)
        : describeRunQueueScripts(result),
    );
    return result.projects.some(
      (project) =>
        project.status === 'unavailable' ||
        project.findings.some((finding) => finding.severity === 'error'),
    )
      ? 1
      : 0;
  }
  /*
   * The consumer root defaults to the working directory: this command is almost
   * always run from inside the consumer, and demanding the path there was the
   * quickest way to fail on the very first call.
   */
  let positional: string | undefined;
  let suiteManifestPath: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--json') {
      json = true;
    } else if (argument === '--suite' && !suiteManifestPath) {
      suiteManifestPath = args[index + 1];
      if (!suiteManifestPath || suiteManifestPath.startsWith('-')) {
        throw new Error('--suite requires a manifest path');
      }
      index += 1;
    } else if (argument && !argument.startsWith('-') && !positional) {
      positional = argument;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  const root = positional ?? '.';
  const result = await doctorConsumer({ root, suiteManifestPath });
  if (json) {
    stdout(JSON.stringify(result, null, 2));
  } else {
    stdout(`${result.state}: ${result.ready ? 'ready' : 'not ready'}`);
    for (const check of result.checks) {
      const mark =
        check.status === 'passed' ? '✓' : check.status === 'warning' ? '⚠' : '✗';
      stdout(`${mark} ${check.detail}`);
    }
    if (result.nextCommand) stdout(`Next: ${result.nextCommand}`);
  }
  /*
   * A blocking check has to block something. Reporting a refusal and exiting
   * zero means no gate, CI step or script can observe it, and the only reader
   * left is a human who happened to look.
   */
  return result.checks.some((check) => check.blocking && check.status === 'failed')
    ? 1
    : 0;
}

if (import.meta.main) {
  process.exit(await runDoctorCli(Bun.argv.slice(2)));
}
