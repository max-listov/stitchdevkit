/**
 * Admit a release or heavy run on the memory this machine has now, never on memory it may have later.
 *
 * Short of headroom, it first pauses the stands the machine lets it pause, then reads the node
 * once more. Still short, it refuses at once with that reading, which names what holds the memory:
 * waiting on stands that never free memory turns a refusal into a stall.
 *
 * A caller may also name what it would rather hold (`prefers`): the headroom in which a second
 * command runs beside the gates instead of after them. Short of that it pauses the same stands,
 * and is never refused for it: the gates fit, and the second command takes its turn.
 */
export async function admitReleaseHeadroom(input: {
  /** The refusal the node gives now, or `null` when it holds the headroom. */
  measure: () => Promise<string | null>;
  /** What the caller would rather hold, or `null` when the node holds it; never a refusal. */
  prefers?: () => Promise<string | null>;
  /** Pause what the machine lets a run pause; resolves once they are stopped. */
  pause: (refusal: string) => Promise<void>;
}): Promise<void> {
  const refusal = await input.measure();
  const reason = refusal ?? (await input.prefers?.()) ?? null;
  if (reason === null) return;
  await input.pause(reason);
  if (refusal === null) return;
  const after = await input.measure();
  if (after !== null) throw new Error(after);
}
