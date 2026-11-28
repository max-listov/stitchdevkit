/** The reason a prewarm is stopped with: its release was refused, so nothing it prepares will run. */
export class PrewarmOfARefusedRelease extends Error {
  constructor() {
    super('prewarm-stopped: the release gates refused, so its prewarm stops');
    this.name = 'PrewarmOfARefusedRelease';
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Run the operator's source gates while the node is prewarmed, and end both before answering.
 *
 * The two ran as one `Promise.all`, which answers at the first rejection and leaves the other half
 * running with nobody waiting for it. A refusal by the gates was printed while the prewarm went on
 * building the artifact into the checkout, staging files in the node's `/tmp` and launching the
 * prewarm of a candidate on production; and a prewarm that failed first left the gates running.
 * Each kept writing into a progress stream already closed, kept the operator's process alive, and
 * raced whatever used the checkout's artifact root next.
 *
 * Now the gates refusing stops the prewarm — between its steps, and in the command it is running —
 * and the refusal is answered once the prewarm has stopped and removed its staging; a prewarm that
 * fails waits for the gates and then fails the release as before. The gates' refusal is the one
 * answered when both fail: it is why the release stopped.
 */
export async function gatesBesidePrewarm<T>(
  gates: () => Promise<T>,
  prewarm: (signal: AbortSignal) => Promise<void>,
): Promise<T> {
  const controller = new AbortController();
  const warming = prewarm(controller.signal).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  const gated = await gates().then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  );
  if (!gated.ok) {
    controller.abort(new PrewarmOfARefusedRelease());
    await warming;
    throw gated.error;
  }
  const warmed = await warming;
  if (warmed) throw warmed.error;
  return gated.value;
}
