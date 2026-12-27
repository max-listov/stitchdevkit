import type { StepOutputObserver } from '../../src/step-output.ts';
import { parseArguments } from './cli-arguments.ts';
import { runBacklog } from './cli-backlog.ts';
import { runCheck } from './cli-check.ts';
import { runClientSourceNames } from './cli-client-source-names.ts';
import { runConnect } from './cli-connect.ts';
import { type CliCommand, CliExit, type ProcessEnvironment } from './cli-context.ts';
import { runDeclaredRequirements } from './cli-declared-requirements.ts';
import { runDocBlocks } from './cli-doc-blocks.ts';
import { runDocViews } from './cli-doc-views.ts';
import { runEpochs } from './cli-epochs.ts';
import { runEvidence } from './cli-evidence.ts';
import { runGateStatus } from './cli-gate-status.ts';
import { runImports } from './cli-imports.ts';
import { runOwnerLeaks } from './cli-owner-leaks.ts';
import {
  runPlanNumbers,
  runRequirementsIndex,
  runRequirementsTrace,
  runStageScope,
} from './cli-plan-checks.ts';
import { runPlugins } from './cli-plugins.ts';
import { runPolicy, runPolicyProfile } from './cli-policy.ts';
import { runProseScripts } from './cli-prose-scripts.ts';
import { runReplyTo } from './cli-reply-to.ts';
import { runRuleLinks } from './cli-rule-links.ts';
import { runScan } from './cli-scan.ts';
import { runStamp } from './cli-stamp.ts';
import { runUnusedDeps } from './cli-unused-deps.ts';
import { runWorkspaceVersions } from './cli-workspace-versions.ts';
import { type QUALITY_COMMANDS, QUALITY_OPERATIONS } from './quality-operations.ts';
import { runTestCommand } from './test-runner.ts';

/** `scan` acts on paths and refuses none; every other operation states its own arguments. */
const OPERATIONS: Record<(typeof QUALITY_COMMANDS)[number], CliCommand> = {
  scan: runScan,
  check: runCheck,
  connect: runConnect,
  imports: runImports,
  policy: runPolicy,
  'policy-profile': runPolicyProfile,
  plugins: runPlugins,
  'unused-deps': runUnusedDeps,
  'workspace-versions': runWorkspaceVersions,
  'rule-links': runRuleLinks,
  backlog: runBacklog,
  'doc-blocks': runDocBlocks,
  'doc-views': runDocViews,
  evidence: runEvidence,
  epochs: runEpochs,
  'declared-requirements': runDeclaredRequirements,
  'reply-to': runReplyTo,
  stamp: runStamp,
  'plan-numbers': runPlanNumbers,
  'requirements-index': runRequirementsIndex,
  'requirements-trace': runRequirementsTrace,
  'stage-scope': runStageScope,
  'gate-status': runGateStatus,
  'client-source-names': runClientSourceNames,
  'owner-leaks': runOwnerLeaks,
  'prose-scripts': runProseScripts,
};
const PATH_OPERATIONS = ['scan'];
const JSON_OPERATIONS = new Set([
  'gate-status',
  'client-source-names',
  'owner-leaks',
  'prose-scripts',
  'doc-blocks',
  'doc-views',
]);

const COMMAND_OF: ReadonlyMap<string, CliCommand> = new Map(Object.entries(OPERATIONS));

/** `test` is not in the table: its arguments after `--` belong to `bun test`, so it leaves before the flag registry reads them. */
const USAGE = `Usage: devkit quality <${[...QUALITY_OPERATIONS].join('|')}> [paths...] [--write] [--write-stages <a,b>] [--fields <a,b>] [--keys <a,b>] [--backlog-roots <a,b>] [--documentation-roots <a,b>] [--repository-key <owner/repo>] [--require <field:date>] [--epochs-dir <path>] [--due] [--now <iso>]`;

interface CliEnvironment {
  cwd: string;
  packageRoot: string;
  environment?: ProcessEnvironment;
  onStepOutput?: StepOutputObserver;
  out(line: string): void;
  err(line: string): void;
}

/** One invocation of the command line, as the exit code it ends with; nothing here exits the process. */
export async function runSemanticCli(
  argv: readonly string[],
  environment: CliEnvironment,
): Promise<number> {
  const [operation, ...operationArgs] = argv;
  if (operation === 'test') return await runTestCommand(operationArgs);
  const command = operation === undefined ? undefined : COMMAND_OF.get(operation);
  if (operation === undefined || command === undefined) {
    environment.err(USAGE);
    return 2;
  }
  const parsed = parseArguments(operationArgs);
  if (parsed.status === 'refused') {
    environment.err(parsed.message);
    return 2;
  }
  if (parsed.options.has('--json') && !JSON_OPERATIONS.has(operation)) {
    environment.err(`${operation} does not accept --json`);
    return 2;
  }
  if (PATH_OPERATIONS.includes(operation) && parsed.paths.length === 0) {
    environment.err(`Usage: devkit quality ${operation} <file-or-directory> [...]`);
    return 2;
  }
  try {
    return await command({
      ...environment,
      options: parsed.options,
      paths: parsed.paths,
    });
  } catch (error) {
    if (error instanceof CliExit) return error.code;
    throw error;
  }
}
