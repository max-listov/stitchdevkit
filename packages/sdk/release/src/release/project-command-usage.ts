import { extractEnvironmentFlag } from '../app/release-env-flag.ts';
import { DEVKIT_RELEASES_USAGE } from '../cli/releases.ts';
import { DEVKIT_ROLLBACK_USAGE } from '../cli/rollback.ts';
import { DEVKIT_SETUP_USAGE } from '../cli/setup-contract.ts';
import { DESKTOP_RELEASE_USAGE } from '../desktop/desktop-release-command.ts';
import { EPOCH_USAGE } from '../epochs/repo-cli.ts';
import { LAUNCH_DIFF_USAGE } from '../launch-diff/command.ts';
import { RELEASE_GATE_USAGE } from '../runner/runner-gate.ts';
import { deployUsage } from '../transports/schemas.ts';
import { RELEASE_CHECK_USAGE } from './check.ts';
import { RELEASE_EXPLAIN_USAGE } from './project-explain-cli.ts';
import { RELEASE_TERMINAL_RESULT_USAGE } from './terminal-result.ts';

function hasHelpFlagBeforeSeparator(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') return false;
    if (token === '--help' || token === '-h') return true;
  }
  return false;
}

/**
 * Offline usage text for release subcommands whose execution otherwise touches node bindings or
 * host state. Returns `null` for commands that already answer `--help` locally without node I/O.
 */
export function offlineReleaseSubcommandHelp(
  command: string,
  rest: readonly string[],
): string | null {
  if (!hasHelpFlagBeforeSeparator(rest)) return null;
  if (command === 'deploy') {
    if (rest[0] === 'result') return RELEASE_TERMINAL_RESULT_USAGE;
    if (rest[0] === 'prepare') {
      return 'Usage: deploy prepare [--component <id> ... | --force-full] [--local] [--out <file>]\nNames and publishes the committed candidate once `devkit verify --gate .` proved its commit. Capture only after this command, using its sha.';
    }
    if (rest[0] === 'deployment-install') {
      return 'Usage: deploy deployment-install [--apply] [--json] [--sha <40-hex SHA>]\nPlan or apply a published deployment on a prepared empty node.';
    }
    return deployUsage();
  }
  if (command === 'epoch') return EPOCH_USAGE;
  if (command === 'gate') return RELEASE_GATE_USAGE;
  if (command === 'bundle') {
    return 'Usage: devkit release bundle\n\nBuild the runner bundle the node executes.';
  }
  if (command === 'first-host') {
    return 'Usage: devkit release first-host [--prepare] [--json]\n\nCheck (or prepare) node readiness before the first release.';
  }
  if (command === 'adopt') {
    return 'Usage: devkit release adopt\n\nRead the installed package and declaration of a managed application; writes nothing.';
  }
  if (command === 'bind') {
    return 'Usage: devkit bind <environment> --node <ssh-alias> [--json]\n\nBind an environment of this project to its target node on this machine.';
  }
  return null;
}

/**
 * Resolve offline help text for top-level or subcommand `devkit release ...` invocations before
 * inspecting declarations or `node_modules`.
 */
export function offlineReleaseCommandHelp(
  args: readonly string[],
  program: string,
): string | null {
  const extractedEnv = extractEnvironmentFlag(args);
  const effectiveArgs = extractedEnv.error === undefined ? extractedEnv.args : args;
  const [command = '', ...rest] = effectiveArgs;
  if (command === '--help' || command === '-h' || command === 'help') {
    return releaseProjectUsage(program);
  }
  if (!hasHelpFlagBeforeSeparator(rest)) return null;
  if (command === 'setup') return DEVKIT_SETUP_USAGE;
  if (command === 'releases') return DEVKIT_RELEASES_USAGE;
  if (command === 'rollback') return DEVKIT_ROLLBACK_USAGE;
  if (command === 'check') return RELEASE_CHECK_USAGE;
  if (command === 'explain') return RELEASE_EXPLAIN_USAGE;
  if (command === 'launch-diff') return LAUNCH_DIFF_USAGE;
  if (command === 'desktop') return DESKTOP_RELEASE_USAGE;
  return offlineReleaseSubcommandHelp(command, rest);
}

/** The operator's commands, one line each: what `runner.ts --help` and a bare `runner.ts` print. */
export function releaseProjectUsage(program: string): string {
  return [
    `Usage: ${program} <command> [options] [-e <env>]`,
    '',
    '  -e <env>     target deployment environment for defineApp declarations (default: production)',
    '',
    '  explain      the resolved declaration (release-explain/v1 JSON), or --diff <baseline.json> [--json] [--node]',
    '  launch-diff  read-only diff of declared process launch fields against the live node (0 unchanged, 2 changed, 3 unknown)',
    '  check        gates and builds of the working tree, then what a deploy would refuse; check --help says more',
    '  bundle       build the runner bundle the node executes',
    '  adopt        read the installed package and the declaration of a managed application; writes nothing',
    '  bind         bind an environment of this project to a node: bind <env> --node <ssh alias>',
    '  setup        complete first release in one command: bind, first-host, env, deploy',
    '  releases     list active and retained releases for this deployment [--json]',
    '  rollback     roll back to a retained release (auto-selects previous when SHA is omitted) [--json]',
    '  env          manage deployment environment keys without printing secret values (<list|set|unset|diff>)',
    '  first-host   read-only readiness of the node before the first release (--prepare creates bare repo and product registry)',
    '  deploy       release the committed HEAD; deploy --help lists its options',
    '               deploy verify, deploy --rollback <retained SHA>, deploy result, deploy cancel, deploy gc',
    '  epoch        observation epochs: status, check, context, open, due, init',
    '  desktop      prepare, verify, smoke and publish a signed and notarized Mac application; desktop --help lists its options',
    '  gate         run the declared gates of this checkout',
    '  release-run  run one engine command as a release run executes it on its node, for a fixture',
    '               that drives the engine on an isolated node: release-run deploy --sha <sha> …',
    '',
    'The other commands of the engine are the ones a node runs against its release root.',
  ].join('\n');
}
