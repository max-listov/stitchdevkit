/**
 * What every status line is, and how a question reaches a node.
 *
 * The shape of a line lived twice — once in `status.ts` and once in
 * `status-channel.ts`, identical but for a `readonly` — and the way to read a
 * file on a declared replica lived inside the channel reader as four inline
 * `ssh` arguments. Neither was a problem while there was one reader; the second
 * reader is what makes it one, because a third copy is how two lines about the
 * same fleet start disagreeing about what `unknown` means.
 */

/**
 * One measurement, with three outcomes rather than two.
 *
 * `unknown` is not a softer `bad`: it says the question could not be asked, and
 * a status that answers `ok` to a question it could not ask is worse than no
 * status at all.
 */
export type Line = {
  readonly subject: string;
  readonly state: 'ok' | 'bad' | 'unknown';
  readonly detail: string;
};

/** How this command runs something, injected so every reader is testable. */
export type ReadCommand = (
  argv: readonly string[],
  options?: { privileged?: boolean },
) => Promise<{ code: number | null; out: string }>;

/**
 * A node this project answers for.
 *
 * `host` absent means this machine — the publisher — and it is absent rather
 * than set to a local name, because "no hop" and "a hop to something called
 * localhost" are different commands with different failure modes.
 */
export type FleetNode = {
  readonly label: string;
  readonly host?: string;
};

/**
 * Run one read on a node, local or remote, through the same door.
 *
 * `BatchMode` so a host that would prompt fails instead of hanging a command
 * whose whole promise is answering in about a second, and a connect timeout for
 * the same reason. The command is shell text because that is what the far side
 * has: `readlink`, `test -f` and `cat` are three questions and a node answers
 * them in its own shell either way.
 */
export async function readOnNode(
  run: ReadCommand,
  node: FleetNode,
  command: string,
): Promise<{ code: number | null; out: string }> {
  return node.host === undefined
    ? run(['sh', '-c', command], { privileged: true })
    : run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', node.host, command]);
}
