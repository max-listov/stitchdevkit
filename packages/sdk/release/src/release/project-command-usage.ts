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
