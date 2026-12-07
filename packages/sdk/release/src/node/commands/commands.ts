import path from 'node:path';

/**
 * Every read command a node installs, named once.
 *
 * These used to be six parallel literals — the source map, the compile inputs,
 * the staged outputs, the compile pairs, the symlinks and the profile paths —
 * and adding a command meant editing all six. Adding it to five is not a
 * compile error, it is a command that exists in source and on no machine, which
 * is exactly what happened: a port-ownership reader shipped, the one consumer
 * that needed it could not run it, and the temptation was the thing the rule
 * forbids — scan the sockets and guess.
 *
 * One list, six derivations. A new command is a line here and nothing else.
 */
interface NodeCommand {
  /** The name on disk, which is also the name in a wire allowlist. */
  command: string;
  /** Its entrypoint, relative to the package root. */
  source: string;
  /**
   * Whether running it can change this node.
   *
   * A remote reader is authorized command by command, and the list of names it
   * needs is not the list of names this node installs: `deployment-retire` and
   * `deployment-register` change what the node owns, and belong in nobody's
   * read allowlist. Nothing said which was which, so an operator authorizing a
   * lane had to work it out from the names — one node ended up with the right
   * four by instinct, and another with none at all, and from outside those two
   * are indistinguishable from "this node has no lane".
   */
  effect: 'read' | 'mutate';
}

/* A literal table without an assertion: the parameter keeps each name's type. */
function literalTable<const T extends Readonly<Record<string, NodeCommand>>>(
  table: T,
): T {
  return table;
}

export const NODE_COMMANDS = literalTable({
  devkit: { command: 'devkit', source: 'release/src/devkit-cli.js', effect: 'mutate' },
  /* Typed repository DEV stand launcher over systemd, installed globally on the host PATH. */
  devkitDev: {
    command: 'devkit-dev',
    source: 'release/src/dev-stand/cli.js',
    effect: 'mutate',
  },
  workloadRun: {
    command: 'node-workload-run',
    source: 'release/src/run/workload/launch-cli.js',
    effect: 'mutate',
  },
  runs: {
    command: 'node-release-runs-read',
    source: 'release/src/node/release/runs-read-cli.js',
    effect: 'read',
  },
  maintenanceReceipt: {
    command: 'node-maintenance-receipt-read',
    source: 'release/src/node/read/maintenance-receipt-read-cli.js',
    effect: 'read',
  },
  liveLog: {
    command: 'node-release-log-follow',
    source: 'release/src/node/release/log-follow-cli.js',
    effect: 'read',
  },
  locator: {
    command: 'node-locator-read',
    source: 'release/src/node/read/locator-read-cli.js',
    effect: 'read',
  },
  observationSources: {
    command: 'node-observation-sources-read',
    source: 'release/src/node/observation/sources-read-cli.js',
    effect: 'read',
  },
  abandonedRuns: {
    command: 'node-abandoned-runs',
    source: 'release/src/node/release/abandoned-runs-cli.js',
    effect: 'mutate',
  },
  /*
   * The declaration is node policy — a caller list, not a version — so it has to
   * be publishable without one. It was not: the installer was the only writer,
   * and a surface already at the offered version is not reinstalled, so an
   * edited profile changed nothing until a release happened to move.
   */
  serviceDeclare: {
    command: 'node-service-declare',
    source: 'release/src/node/service/declare-cli.js',
    effect: 'mutate',
  },
  /* What this node publishes for application Wire services and whether each is answerable; reads only. */
  wireServiceStatus: {
    command: 'node-wire-service-status',
    source: 'release/src/node/service/wire-service-status-cli.js',
    effect: 'read',
  },
  /* The inverse of declaring an application's Wire service: out of the wire configuration, then its files. */
  serviceWithdraw: {
    command: 'node-service-withdraw',
    source: 'release/src/node/service/withdraw-cli.js',
    effect: 'mutate',
  },
  /*
   * A product installer's statement that some units on this node are its own.
   * Attribution data, not a version, so it is written without a release — and by
   * the installer on the node, not by a remote caller.
   */
  unitDeclare: {
    command: 'node-unit-declare',
    source: 'release/src/node/unit-declare-cli.js',
    effect: 'mutate',
  },
  /*
   * The node half of epochs: the baseline of an epoch and, on request, the exact
   * reset of a project's log files. Root only, reached over ssh by the repository
   * side, so it is never part of a remote reader's allowlist.
   */
  epoch: {
    command: 'node-epoch',
    source: 'release/src/epochs/node-cli.js',
    effect: 'mutate',
  },
  /*
   * Rotates the route logs this node owns once they reach the size the node allows. Run by the
   * update timer after each update check, so no unit of its own exists.
   */
  logRotate: {
    command: 'node-log-rotate',
    source: 'release/src/node/release/log-rotate-cli.js',
    effect: 'mutate',
  },
  /* Park, wake, hold/pin and idle-sweep declared development stands on this node. */
  devStand: {
    command: 'node-dev-stand',
    source: 'release/src/node/dev-stands/cli.js',
    effect: 'mutate',
  },
  /* Inspect, judge and write this node's own run-envelope, release-memory and run-priorities files. */
  policy: {
    command: 'node-policy',
    source: 'release/src/node/policy/cli.js',
    effect: 'mutate',
  },
  /* Report active, orphaned, and settling stand pauses plus recent pause history; reads only. */
  standPauses: {
    command: 'node-stand-pauses-read',
    source: 'release/src/node/memory/stand-pauses-read-cli.js',
    effect: 'read',
  },
  /* What the retention of this node's release trees is doing; reads only. */
  releaseGcStatus: {
    command: 'node-release-gc-status',
    source: 'release/src/node/release/gc-status-cli.js',
    effect: 'read',
  },
  surfaceUpdate: {
    command: 'node-surface-update',
    source: 'release/src/node/update/surface-update-cli.js',
    effect: 'mutate',
  },
  /*
   * A publication has no node — it goes to a registry, from CI — so this is not
   * a node command in the sense the others are. It is installed on nodes all
   * the same, because the machine that runs a publishing pipeline is a machine
   * somebody already has, and a tool nobody can reach is a tool nobody uses.
   */
  publicationObserve: {
    command: 'publication-observe',
    source: 'release/src/publication/observe-cli.js',
    effect: 'mutate',
  },
  publicationCandidate: {
    command: 'publication-candidate',
    source: 'release/src/publication/candidate-cli.js',
    effect: 'mutate',
  },
  /*
   * The read half, as its own name. A remote reader is authorized command by
   * command, so a reader and a writer behind one name means the ledger can be
   * written by anyone allowed to look at it — or, as happened, cannot be looked
   * at by anyone at all, because the safe answer is to authorize neither.
   */
  publicationRuns: {
    command: 'publication-runs-read',
    source: 'release/src/publication/runs-read-cli.js',
    effect: 'read',
  },
  retire: {
    command: 'deployment-retire',
    source: 'release/src/deployment/retire-cli.js',
    effect: 'mutate',
  },
  register: {
    command: 'deployment-register',
    source: 'release/src/deployment/register-cli.js',
    effect: 'mutate',
  },
  reseal: {
    command: 'observation-journal-reseal',
    source: 'release/src/node/observation/journal-reseal-cli.js',
    effect: 'mutate',
  },
});

function literalList<const T extends readonly Pick<NodeCommand, 'command' | 'source'>[]>(
  list: T,
): T {
  return list;
}

/**
 * The commands the node's one executable answers to that are not node commands: they are not
 * a remote reader's to authorize, so they are in no read or mutate list and no export inventory.
 */
const HOST_COMMANDS = literalList([
  { command: 'apps', source: 'release/src/apps/cli.js' },
  { command: 'event-capture', source: 'release/src/host-apps/event-capture-cli.js' },
  { command: 'node-read-service', source: 'release/src/node/resident/node-read-run.js' },
]);

/**
 * Every command the installer compiles into the one executable, and the only list the
 * dispatcher's names, its entrypoint table and the installer's sources are derived from.
 */
export const INSTALLED_COMMANDS = [...HOST_COMMANDS, ...Object.values(NODE_COMMANDS)];

function mapCommands(project: (entry: NodeCommand) => string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(NODE_COMMANDS).map(([key, entry]) => [key, project(entry)]),
  );
}

/** Where each command lives once installed, under one bin directory. */
export function nodeCommandPaths(binRoot: string): Record<string, string> {
  return mapCommands((entry) => path.join(binRoot, entry.command));
}

/**
 * The commands a remote reader may be authorized to call, by name.
 *
 * This is the answer an operator needs when opening a lane: the node installs
 * commands of which only some change what it owns, and the list of names to
 * authorize would otherwise have to be inferred. Sorted,
 * because it is copied into another system's configuration and a stable order
 * makes two nodes comparable.
 */
export function nodeReadCommandNames(): string[] {
  return Object.values(NODE_COMMANDS)
    .filter((entry) => entry.effect === 'read')
    .map((entry) => entry.command)
    .sort();
}

/** The commands that change this node, named so they are not authorized by accident. */
export function nodeMutatingCommandNames(): string[] {
  return Object.values(NODE_COMMANDS)
    .filter((entry) => entry.effect === 'mutate')
    .map((entry) => entry.command)
    .sort();
}
