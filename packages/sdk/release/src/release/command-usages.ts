/** Usage texts for release subcommands, kept separate so help lookup loads no command implementation. */

export const DESKTOP_RELEASE_USAGE = [
  'Usage: bun scripts/release/runner.ts desktop <command> [options]',
  '',
  '  prepare --channel <name> --version <x.y.z> --notes <text> --output <directory> [--signed-only]',
  '            build, sign every declared binary, notarize, verify, pack and sign the update;',
  '            writes the package and prepared-update.json, publishes nothing',
  '  verify --app <path.app> [--signed-only]',
  '            the signatures, entitlements, stapled ticket and Gatekeeper verdict of a bundle',
  '  smoke --app <path.app>',
  '            prove the offline sandbox profile and run the declared smoke over a bundle',
  '  publish --receipt <prepared-update.json>',
  '            re-hash the prepared package and hand it to the declared publisher',
].join('\n');

export const EPOCH_USAGE = [
  'Usage: devkit release epoch <status|check|context|open|due|init> [options]',
  '',
  '  status   read active epoch status against the bound node [--json] [--subject <name>]',
  '  check    verify active epoch journal matches the node baseline [--json] [--subject <name>]',
  '  context  collect active epoch audit window, logs and probe numbers [--json] [--subject <name>]',
  '  open     open a new epoch on the bound node [--subject <name>] [--cadence <iso>] [--reset] [--confirm <digest>] [--adopt] [--participant <spec>] [--project <key>]',
  '  due      check locally whether the active epoch slice is due [--json] [--subject <name>]',
  '  init     create epoch journal templates locally [--force]',
].join('\n');

export const RELEASE_GATE_USAGE = [
  'Usage: devkit release gate [--local] [--plan <json>] [--evidence-out <file>] [--exclude-gates <json>]',
  '',
  '  --local                 probe this machine for a retired-deployment handoff before running gates',
  '  --plan <json>           execute only the gates selected by a component release plan',
  '  --evidence-out <file>   run source-side gates and write transport gate evidence to <file>',
  '  --exclude-gates <json>  exclude listed component gate ids (cannot combine with --plan or --evidence-out)',
].join('\n');

export const RELEASE_CHECK_USAGE = [
  'Usage: check',
  '',
  'Proves the working tree as a release candidate before anything is tagged or deployed:',
  '  1. what a deploy refuses only after its tag is published: files the node reads that no',
  '     commit holds, the passport, the packaging of the runner, the product version with its',
  '     release notes, the migrations the release brings, and whether every unit reaches the',
  '     node directories it declares on the node the deployment is bound to;',
  '  2. a candidate of the working tree, tracked changes and untracked files included, in an',
  '     isolated dependency tree: its install, every declared gate and every declared build,',
  "     in the node's build frame when this process can open it;",
  '  3. one line saying what this host can carry of the release.',
  '',
  'It takes no options. It tags, pushes and deploys nothing; staged changes stay as they are.',
].join('\n');

export const RELEASE_EXPLAIN_USAGE = [
  'Usage: explain [options]',
  '',
  '  --json               emit versioned JSON (release-explain/v1, or release-explain-diff/v1 with --diff)',
  '  --diff <file>        compare the current release plan against a saved release-explain/v1 JSON baseline',
  '  --node               ask the bound target node for nodeFacts and trafficSwitching',
  '  --local              bind explain --node against this machine as the target node',
  '  --help, -h           print this usage',
  '',
  'Without --diff, explain prints the release-explain/v1 JSON document and exits 0.',
  'With --diff, explain exits 0 when unchanged and 1 when structural plan changes are found.',
].join('\n');

export const RELEASE_TERMINAL_RESULT_USAGE =
  'Usage: deploy result --sha <40-hex SHA> --attempt <UUID> --invocation-id <UUID> [--direct|--local] [--json] [--progress-file <file>]';

export const DEVKIT_ROLLBACK_USAGE = [
  'Usage: devkit rollback [sha] [options]',
  '',
  'Roll back to a retained release. When <sha> is omitted, selects the previous',
  'rollback-capable retained release automatically.',
  '',
  'Options:',
  '  --sha <40-hex-sha>     Explicit release SHA to roll back to',
  '  --local                Execute rollback on this machine (local runtime root)',
  '  --runtime-root <dir>   Explicit local runtime root',
  '  -e <env>               Target deployment environment',
  '  --json                 Print structured JSON (devkit-rollback/v1)',
].join('\n');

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

export const LAUNCH_DIFF_USAGE = [
  'Usage: devkit release launch-diff [options] [-e <env>]',
  '',
  'Compare declared process launch definitions against the live node before release (read-only).',
  '',
  '  --json                  emit a machine-readable launch-diff-report/v1 JSON document',
  '  --legacy-dump <file>    compare against a legacy process-manager JSON snapshot instead of systemd',
  '  --local                 query systemd on this machine without SSH',
  '  -h, --help              show this help',
  '',
  'Exit codes:',
  '  0  unchanged  live launch matches the release declaration',
  '  2  changed    one or more launch fields or processes differ',
  '  3  unknown    node unreachable or a live process definition could not be read',
].join('\n');
