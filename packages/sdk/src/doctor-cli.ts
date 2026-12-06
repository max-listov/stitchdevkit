#!/usr/bin/env -S bun --no-env-file

import {
  describeBacklogClassification,
  inspectBacklogClassification,
} from '../quality/src/backlog-classification.ts';
import { doctorConsumer } from './doctor.ts';
import { describeRunQueueScripts, inspectRunQueueScripts } from './doctor-run-queue.ts';

const USAGE = [
  'Usage:',
  '  devkit-doctor [consumer-root] [--json] [--suite <manifest-path>]',
  '  devkit-doctor --backlogs <project-root...> [--json]',
  '  devkit-doctor --run-queue <project-root...> [--json]',
  '  devkit-doctor --help',
].join('\n');

const args = Bun.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
if (args[0] === '--backlogs') {
  const roots = args.slice(1).filter((argument) => argument !== '--json');
  if (roots.length === 0 || roots.some((root) => root.startsWith('--')))
    throw new Error('Usage: devkit-doctor --backlogs <project-root...> [--json]');
  const result = await inspectBacklogClassification(roots);
  console.log(
    args.includes('--json')
      ? JSON.stringify(result, null, 2)
      : describeBacklogClassification(result),
  );
  process.exit(
    result.projects.some((project) => project.status === 'unavailable') ? 1 : 0,
  );
}
if (args[0] === '--run-queue') {
  const roots = args.slice(1).filter((argument) => argument !== '--json');
  if (roots.length === 0 || roots.some((root) => root.startsWith('--')))
    throw new Error('Usage: devkit-doctor --run-queue <project-root...> [--json]');
  const result = await inspectRunQueueScripts(roots);
  console.log(
    args.includes('--json')
      ? JSON.stringify(result, null, 2)
      : describeRunQueueScripts(result),
  );
  process.exit(
    result.projects.some(
      (project) =>
        project.status === 'unavailable' ||
        project.findings.some((finding) => finding.severity === 'error'),
    )
      ? 1
      : 0,
  );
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
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`${result.state}: ${result.ready ? 'ready' : 'not ready'}`);
  for (const check of result.checks) {
    const mark = check.status === 'passed' ? '✓' : check.status === 'warning' ? '⚠' : '✗';
    console.log(`${mark} ${check.detail}`);
  }
  if (result.nextCommand) console.log(`Next: ${result.nextCommand}`);
}
/*
 * A blocking check has to block something. Reporting a refusal and exiting
 * zero means no gate, CI step or script can observe it, and the only reader
 * left is a human who happened to look.
 */
process.exit(
  result.checks.some((check) => check.blocking && check.status === 'failed') ? 1 : 0,
);
