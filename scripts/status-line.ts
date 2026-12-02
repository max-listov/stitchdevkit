/**
 * What every status line is, and how a question runs on the observed node.
 *
 * Sharing `Line`, `FleetNode`, `ReadCommand` and `readOnNode` across every status
 * reader keeps one definition of what `unknown` means and one door for running
 * local shell probes.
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

/** A node this status command observes. */
export type FleetNode = {
  readonly label: string;
};

/**
 * Run one local shell probe on the observed node.
 *
 * The command is shell text: `readlink`, `test -f` and `cat` are three
 * questions answered in one privileged `sh -c` invocation.
 */
export async function readOnNode(
  run: ReadCommand,
  _node: FleetNode,
  command: string,
): Promise<{ code: number | null; out: string }> {
  return run(['sh', '-c', command], { privileged: true });
}
