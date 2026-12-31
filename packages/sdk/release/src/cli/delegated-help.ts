import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';

const DELEGATED_HELP_ENTRIES: ReadonlyArray<{
  readonly name: string;
  readonly description: string;
}> = [
  {
    name: 'setup',
    description:
      'Complete the first release of a project in one command (bind -> first-host -> env -> deploy).',
  },
  {
    name: 'deploy',
    description: 'Release the committed HEAD of the current project (--local, --json).',
  },
  {
    name: 'releases',
    description:
      'List active and retained releases for the current project deployment [--json].',
  },
  {
    name: 'rollback',
    description:
      'Roll back to a retained release; automatically chooses the previous retained release when SHA is omitted [--json].',
  },
  {
    name: 'env',
    description:
      'Manage deployment environment files without ever printing secret values (<list|set|unset|diff> [--json]).',
  },
  {
    name: 'bind',
    description:
      'Bind a project environment to a target node (<env> --node <ssh-alias> [--json]).',
  },
  {
    name: 'explain',
    description:
      'Show the resolved project declaration and execution capabilities [--node].',
  },
  {
    name: 'check',
    description: 'Run project gates, builds, and pre-deploy checks [--json].',
  },
  {
    name: 'launch-diff',
    description:
      'Compare declared process launch fields against live systemd units [--json].',
  },
  {
    name: 'release',
    description: 'Full release engine CLI for the current project (<command> [options]).',
  },
  {
    name: 'dev',
    description:
      'Manage the current repository declared dev stand over systemd (Linux) or launchd (macOS) (<explain|apply|up|down|restart|status|ready|ports|graph|logs|remove> [options]).',
  },
  {
    name: 'process',
    description:
      'Run and manage ad-hoc background daemons over systemd (Linux) or launchd (macOS) without a declaration file (<run|update|list|status|logs|restart|stop|delete|export> [options]).',
  },
  {
    name: 'run',
    description:
      'Run a one-shot heavy command (test/build/gate) in the shared node admission queue — not a background daemon (--label <name> [--project <id>] -- <command> ...), with steps counted from its own lines (--progress-match <regexp> --progress-total <n>), or show how long its runs take (history [--label <name>]).',
  },
  {
    name: 'doctor',
    description:
      'Inspect consumer readiness, backlogs and run-queue scripts, or whether this machine enters the hosts it releases to with its own keys (--release-hosts) [--json].',
  },
  {
    name: 'doc',
    description:
      'Check the blocks, media, local links and header words of Markdown documents, list how research, decisions and architecture stand, or attach media into <docs>/assets/<doc>/ (<check|status|attach>) [--json].',
  },
  {
    name: 'evidence',
    description:
      'Finish the evidence of a task from its shots, check it, or put pictures of before and after side by side (build <task.md>|check [paths]|collage <proof.json>) [--json].',
  },
  {
    name: 'verify',
    description:
      'Verify installed DevKit release, signed release, or run declared gates [--gate].',
  },
  {
    name: 'site',
    description:
      'Verify a dynamic site on a local stand or compare two reports (verify|compare).',
  },
  {
    name: 'installable',
    description:
      'Notarize, seal, prove and publish a release an application installs (seal|verify|prove|script|notarize|publish|new-key|identity).',
  },
  {
    name: 'quality',
    description:
      'Run semantic quality checks, passport validation, backlog checks, and gate status.',
  },
  {
    name: 'projects',
    description:
      'List every project of this machine with its checkouts [--json], or name the folder its repositories are in (folder <directory>).',
  },
  {
    name: 'backup',
    description:
      'Keep an encrypted copy of the work of this machine that is published nowhere, and write it out again (<snapshot|restore|list|prune|check|watch>) [--json].',
  },
  {
    name: 'task',
    description:
      'Write a task, take it, put it off, close it, tick its items or show it, with its folder, dates and journal together (new|take|hold|done|freeze|tick|check|settle|delivered|show|list [--json]).',
  },
  {
    name: 'delivery',
    description:
      'Time the way of a product from the change to the machine, stage by stage beside the earlier deliveries (start|end|stop|show [--json]).',
  },
  {
    name: 'batch',
    description:
      'Let one session check what several write in one repository: the others get no run place (open|check|close|show [--json]).',
  },
  {
    name: 'preview',
    description:
      'Release with an unpublished family package from its tree, then retire it to npm [add|retire].',
  },
  {
    name: 'vendored',
    description: 'Inspect or update vendored archive dependencies [--update] [--json].',
  },
  {
    name: 'artifact-gate',
    description:
      'Verify release artifact publication lag across declared channels [--json].',
  },
  {
    name: 'land',
    description: 'Prepare or atomically apply a verified batch land manifest [--json].',
  },
  {
    name: 'deps',
    description:
      'Upgrade project dependencies while honoring passport pins and quarantines [--json].',
  },
  {
    name: 'prisma',
    description:
      'Watch-safe Prisma client generation with a gitignored fingerprint inside the output directory (generate [--check] [--force] [--json]).',
  },
  {
    name: 'sqlite',
    description:
      'The one SQLite file of an application: apply its migrations, copy it, check it (<migrate|copy|check>) [--json].',
  },
  {
    name: 'apps',
    description:
      'Observe and control host applications, declared dev stands, and ad-hoc processes on a node (<list|status|top|start|stop|restart|logs|doctor>).',
  },
  {
    name: 'apps-install',
    description:
      'Install or reconcile host apps binaries and node services on a Linux/macOS host.',
  },
  {
    name: 'queue',
    description:
      'Show who holds and who waits for a run place, put a project or one run first for a time, or say anew what a waiting run is for (<show|raise|lower|describe>) [--json].',
  },
  {
    name: 'release-history',
    description:
      'Every release this machine made, deployments and publications, found by project, outcome and date, and why the failed ones failed (<list|show|upcoming|note|take|settle|accept>) [--json].',
  },
  {
    name: 'settings',
    description:
      'Show the settings of this node, or change one: settings [name] [key] [value] --why "…" [--reset] [--dry-run] [--json].',
  },
];

/** Every top-level subcommand handled by `dispatch.ts` (derived from `DELEGATED_HELP_ENTRIES`). */
export const DELEGATED_COMMAND_NAMES: ReadonlySet<string> = new Set(
  DELEGATED_HELP_ENTRIES.map((entry) => entry.name),
);

/** Help command descriptors registered on `runTerminalCli` so `devkit --help` lists every command. */
export function delegatedHelpCommands() {
  return DELEGATED_HELP_ENTRIES.map((entry) =>
    defineCliCommand({
      name: entry.name,
      description: entry.description,
      input: z.strictObject({}),
      output: z.strictObject({}),
      handler: () => ({}),
      present: () => '',
    }),
  );
}
