interface ProcessStreamState {
  inFlight: number;
  needDrain: boolean;
  closed: boolean;
  waiters: Set<() => void>;
}

const TRACKED_STREAMS = new WeakMap<NodeJS.WriteStream, ProcessStreamState>();

function isClosedPipeError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED')
  );
}

function isStreamDrained(stream: NodeJS.WriteStream, state: ProcessStreamState): boolean {
  return (
    state.closed ||
    stream.destroyed ||
    !stream.writable ||
    (state.inFlight === 0 &&
      !state.needDrain &&
      !stream.writableNeedDrain &&
      stream.writableLength === 0)
  );
}

function notifyWaiters(stream: NodeJS.WriteStream, state: ProcessStreamState): void {
  if (!isStreamDrained(stream, state)) return;
  const pending = [...state.waiters];
  state.waiters.clear();
  for (const waiter of pending) waiter();
}

function trackProcessStream(stream: NodeJS.WriteStream): ProcessStreamState {
  const existing = TRACKED_STREAMS.get(stream);
  if (existing) return existing;

  const state: ProcessStreamState = {
    inFlight: 0,
    needDrain: false,
    closed: false,
    waiters: new Set(),
  };
  TRACKED_STREAMS.set(stream, state);

  stream.on('drain', () => {
    state.needDrain = false;
    notifyWaiters(stream, state);
  });
  stream.on('close', () => {
    state.closed = true;
    state.inFlight = 0;
    state.needDrain = false;
    notifyWaiters(stream, state);
  });
  stream.on('error', (error: unknown) => {
    state.closed = true;
    state.inFlight = 0;
    state.needDrain = false;
    notifyWaiters(stream, state);
    if (!isClosedPipeError(error) && stream.listenerCount('error') <= 1) throw error;
  });

  const originalWrite = stream.write.bind(stream);
  const trackedWrite: NodeJS.WriteStream['write'] = (
    chunk: Uint8Array | string,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    const encoding =
      typeof encodingOrCallback === 'function' ? undefined : encodingOrCallback;
    const userCallback =
      typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    const tracked = !state.closed && !stream.destroyed && stream.writable;
    let settled = false;
    if (tracked) state.inFlight += 1;

    const onWriteComplete = (error?: Error | null): void => {
      if (!settled) {
        settled = true;
        if (error && (isClosedPipeError(error) || !stream.writable || stream.destroyed)) {
          state.closed = true;
          state.inFlight = 0;
          state.needDrain = false;
        } else if (tracked && state.inFlight > 0) {
          state.inFlight -= 1;
        }
        notifyWaiters(stream, state);
      }
      userCallback?.(error);
    };

    try {
      const ok =
        encoding !== undefined
          ? originalWrite(chunk, encoding, onWriteComplete)
          : originalWrite(chunk, onWriteComplete);
      if (!ok && !settled && !state.closed) {
        state.needDrain = true;
      }
      return ok;
    } catch (error) {
      if (!settled) {
        settled = true;
        if (tracked && state.inFlight > 0) state.inFlight -= 1;
        notifyWaiters(stream, state);
      }
      throw error;
    }
  };

  stream.write = trackedWrite;
  return state;
}

trackProcessStream(process.stdout);
trackProcessStream(process.stderr);

function flushStream(stream: NodeJS.WriteStream, timeoutMs: number): Promise<void> {
  const state = trackProcessStream(stream);
  if (isStreamDrained(stream, state)) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let done = false;
    const onProgress = () => {
      if (isStreamDrained(stream, state)) finish();
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      state.waiters.delete(finish);
      stream.off('drain', onProgress);
      stream.off('close', finish);
      stream.off('error', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    state.waiters.add(finish);
    stream.on('drain', onProgress);
    stream.once('close', finish);
    stream.once('error', finish);
    if (isStreamDrained(stream, state)) finish();
  });
}

/**
 * Wait for tracked stdout and stderr writes to drain before an explicit `process.exit`.
 *
 * Bun's fast pipe writer leaves `writableLength` at zero and settles empty `write('', cb)`
 * calls immediately even while megabytes remain queued for a slow reader, so tracking
 * per-write callbacks alongside `drain`, `EPIPE`, and `close` prevents truncated piped output
 * while staying bounded when a reader stalls or disconnects.
 */
export async function flushNodeProcessStreams(timeoutMs = 30_000): Promise<void> {
  await Promise.all([
    flushStream(process.stdout, timeoutMs),
    flushStream(process.stderr, timeoutMs),
  ]);
}
