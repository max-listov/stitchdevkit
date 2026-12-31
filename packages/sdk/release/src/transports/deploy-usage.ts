/**
 * Every option `deploy` accepts, with what it does.
 *
 * The parser recognises options in a chain of `else if`, so the list of what
 * exists was readable only by reading the chain — which is what an operator had
 * to do, branch by branch, because `--help` threw `Unknown deploy option`
 * instead of answering. One declaration is the list and the help text both, and
 * a test holds it to the branches, so the two cannot drift into the shape this
 * whole contract keeps finding: one fact stated twice and free to disagree.
 */
export const DEPLOY_OPTIONS: ReadonlyArray<{
  flag: string;
  takes?: string;
  does: string;
}> = Object.freeze([
  { flag: '--json', does: 'print the result as JSON' },
  {
    flag: '--invocation-id',
    takes: '<uuid>',
    does: 'reuse a caller-chosen invocation id',
  },
  {
    flag: '--actor',
    takes: '<spec>',
    does: 'identify the actor initiating this release (JSON, key=value, human:<name>, or unknown)',
  },
  { flag: '--actions', does: 'run through the hosted actions transport' },
  { flag: '--direct', does: 'run against the host directly' },
  { flag: '--local', does: 'run in this checkout' },
  { flag: '--dispatched', does: 'hand the release to a dispatcher' },
  { flag: '--gate-evidence', takes: '<file>', does: 'read gate evidence from a file' },
  {
    flag: '--prewarm-evidence',
    takes: '<file>',
    does: 'read prewarm evidence from a file',
  },
  { flag: '--result-file', takes: '<file>', does: 'write the result to a file' },
  {
    flag: '--progress-file',
    takes: '<file>',
    does: 'write the release-progress/v1 event stream to this file',
  },
  {
    flag: '--release-intent-file',
    takes: '<file>',
    does: 'read the release intent from a file',
  },
  { flag: '--rollback', takes: '<sha>', does: 'roll back to a retained release' },
  { flag: '--force-full', does: 'publish all enabled applications' },
  { flag: '--dirty', does: 'allow a working tree that is not clean' },
  { flag: '--repair-history', does: 'realign history without releasing' },
  {
    flag: '--reanchor-equivalent-history',
    takes: '<old-sha>:<new-sha>',
    does: 'move an anchor to an equivalent commit',
  },
  {
    flag: '--component',
    takes: '<name>',
    does: 'publish this component; repeat the flag for a strict set',
  },
  {
    flag: '--content-overwrite',
    takes: '<scope>',
    does: 'permit overwriting one content scope',
  },
  {
    flag: '--retire-address',
    takes: '<address>',
    does: 'retire one live static-site address for this release only; repeat for multiple',
  },
]);

/** The help text, rendered from the same declaration the parser is held to. */
export function deployUsage(): string {
  const width = Math.max(
    ...DEPLOY_OPTIONS.map(
      (option) => `${option.flag} ${option.takes ?? ''}`.trim().length,
    ),
  );
  return [
    'Usage: deploy [options]',
    '       deploy prepare [--component <id> ... | --force-full] [--local] [--out <file>]   name the final candidate before capture, once devkit verify --gate . proved its commit',
    '       deploy result --sha <SHA> --attempt <UUID> --invocation-id <UUID> [--direct|--local] [--json]',
    '       deploy cancel --sha <40-hex SHA>',
    '       deploy deployment-install --help   plan or apply a published deployment on a prepared empty node',
    '       deploy verify   prove the serving release and record it as serving',
    '       deploy recover-deployment-reservations --sha <serving SHA> --request <UUID> --expected-revision <revision> --expected-digest <registry SHA256>',
    '       deploy recover-database-maintenance --sha <failed SHA> --attempt <failed attempt UUID> [--serving-sha <restored predecessor SHA>] [--release-retired --release-root <directory rebuilt from the failed commit>] [--acknowledge-operator-recovery --operator-receipt <private relative path> --operator-receipt-sha256 <SHA256>] [--dry-run]',
    '       deploy gc       reclaim what the node holds beyond its retention',
    '',
    ...DEPLOY_OPTIONS.map((option) => {
      const left = `${option.flag} ${option.takes ?? ''}`.trim();
      return `  ${left.padEnd(width)}  ${option.does}`;
    }),
  ].join('\n');
}
