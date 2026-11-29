/** The reason a prewarm is stopped with: its release was refused, so nothing it prepares will run. */
export class PrewarmOfARefusedRelease extends Error {
  constructor() {
    super('prewarm-stopped: the release gates refused, so its prewarm stops');
    this.name = 'PrewarmOfARefusedRelease';
  }
}

/** The reason local source gates are stopped with: the node prewarm already failed. */
export class GatesOfAFailedPrewarm extends Error {
  constructor(cause?: unknown) {
    super(
      'source-gates-stopped: the release prewarm failed, so the local source gates stop',
      cause === undefined ? undefined : { cause },
    );
    this.name = 'GatesOfAFailedPrewarm';
  }
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function causedBy(error: unknown, expected: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (current === expected) return true;
    seen.add(current);
    if (current instanceof AggregateError) {
      if (current.errors.some((entry) => causedBy(entry, expected))) return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/**
 * Run the operator's source gates while the node is prewarmed, and end both before answering.
 *
 * When either side refuses first, the other receives an abort signal so neither keeps spending
 * minutes or writing into a closed progress stream for a release that cannot proceed. Both settle
 * and clean up their scratch before the refusal is thrown; when both fail independently, the
 * gates' refusal takes precedence.
 */
export async function gatesBesidePrewarm<T>(
  gates: (signal: AbortSignal) => Promise<T>,
  prewarm: (signal: AbortSignal) => Promise<void>,
): Promise<T> {
  const prewarmController = new AbortController();
  const gatesController = new AbortController();
  let prewarmFailed = false;
  let gatesSettled = false;

  const warming = prewarm(prewarmController.signal).then(
    () => null,
    (error: unknown) => {
      prewarmFailed = true;
      if (!gatesSettled) gatesController.abort(new GatesOfAFailedPrewarm(error));
      return { error };
    },
  );
  let gatesPromise: Promise<T>;
  try {
    gatesPromise = gates(gatesController.signal);
  } catch (error) {
    gatesPromise = Promise.reject(error);
  }
  const gated = await gatesPromise.then(
    (value): Settled<T> => {
      gatesSettled = true;
      return { ok: true, value };
    },
    (error: unknown): Settled<T> => {
      gatesSettled = true;
      return { ok: false, error };
    },
  );
  if (!gated.ok) {
    if (!prewarmFailed) prewarmController.abort(new PrewarmOfARefusedRelease());
    const warmed = await warming;
    if (
      warmed &&
      gatesController.signal.aborted &&
      causedBy(gated.error, gatesController.signal.reason)
    ) {
      throw warmed.error;
    }
    throw gated.error;
  }
  const warmed = await warming;
  if (warmed) throw warmed.error;
  return gated.value;
}
