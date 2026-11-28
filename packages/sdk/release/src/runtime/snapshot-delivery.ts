import {
  type ApplicationSnapshotSinkError,
  type ApplicationSnapshotSinkStatus,
  createApplicationSnapshotSink,
} from 'stitchkit/application';
import {
  type ApplicationRuntimeSnapshot,
  ApplicationRuntimeSnapshotSchema,
  type RuntimeApplication,
} from '../contract/application-snapshot-protocol.ts';

export interface ApplicationPublisherCloseBound {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ApplicationPublisherStatus = Omit<
  ApplicationSnapshotSinkStatus,
  'lastAcceptedRevision' | 'lastDeliveredRevision'
> & {
  lastAcceptedPublication?: number;
  lastDeliveredPublication?: number;
  lastAcceptedSnapshotRevision?: number;
  lastDeliveredSnapshotRevision?: number;
};

export type ApplicationPublisherFailure =
  ApplicationSnapshotSinkError<ApplicationRuntimeSnapshot>;

interface Publication {
  readonly revision: number;
  readonly snapshot: ApplicationRuntimeSnapshot;
}

/** One owner coalescing queue serves events, unchanged heartbeats and the final publication. */
export function createRuntimeSnapshotDelivery(config: {
  application: RuntimeApplication;
  heartbeatIntervalMs: number;
  closeTimeoutMs: number;
  write(snapshot: ApplicationRuntimeSnapshot): Promise<void>;
  onError?(failure: ApplicationPublisherFailure): void | Promise<void>;
}) {
  let sequence = 0;
  let accepted: ApplicationRuntimeSnapshot | undefined;
  let delivered: ApplicationRuntimeSnapshot | undefined;
  let unsubscribe: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let starting: Promise<ApplicationPublisherStatus> | undefined;
  let closing = false;
  let resolveFirst: (() => void) | undefined;
  let rejectFirst: ((error: unknown) => void) | undefined;
  const first = new Promise<void>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  // tolerates: this observer prevents an unhandled rejection; start() still awaits the same original refusal.
  void first.catch(() => undefined);

  const report = (failure: ApplicationPublisherFailure) => {
    // tolerates: diagnostics failing after the original publication error was reported.
    void Promise.resolve()
      .then(() => config.onError?.(failure))
      .catch(() => undefined);
  };
  const sink = createApplicationSnapshotSink<Publication>({
    async write(publication) {
      await config.write(publication.snapshot);
      delivered = publication.snapshot;
      resolveFirst?.();
      resolveFirst = undefined;
      rejectFirst = undefined;
    },
    onSinkError({ error, snapshot: publication }) {
      rejectFirst?.(error);
      resolveFirst = undefined;
      rejectFirst = undefined;
      report({ error, snapshot: publication.snapshot });
    },
  });

  const getStatus = (): ApplicationPublisherStatus => {
    const { lastAcceptedRevision, lastDeliveredRevision, ...status } = sink.getStatus();
    return {
      ...status,
      ...(lastAcceptedRevision !== undefined && {
        lastAcceptedPublication: lastAcceptedRevision,
      }),
      ...(lastDeliveredRevision !== undefined && {
        lastDeliveredPublication: lastDeliveredRevision,
      }),
      ...(accepted && { lastAcceptedSnapshotRevision: accepted.revision }),
      ...(delivered && { lastDeliveredSnapshotRevision: delivered.revision }),
    };
  };

  const publish = (refresh = false) => {
    const snapshot = ApplicationRuntimeSnapshotSchema.parse(
      config.application.getSnapshot(),
    );
    if (snapshot.id !== config.application.id)
      throw new Error('application-snapshot-id-mismatch');
    if (
      accepted &&
      (snapshot.epoch !== accepted.epoch || snapshot.revision < accepted.revision)
    )
      throw new Error('application-snapshot-order-mismatch');
    if (!refresh && accepted?.revision === snapshot.revision) return;
    if (sink.publish({ revision: ++sequence, snapshot })) accepted = snapshot;
  };

  const publishObserved = (refresh = false) => {
    try {
      publish(refresh);
    } catch (error) {
      if (accepted) report({ error, snapshot: accepted });
    }
  };

  const close = (bound: ApplicationPublisherCloseBound = {}) => {
    const timeoutMs = bound.timeoutMs ?? config.closeTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
      throw new TypeError(
        'application publisher close requires a finite non-negative timeout',
      );
    if (!closing) {
      closing = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      const detach = unsubscribe;
      unsubscribe = undefined;
      try {
        detach?.();
      } catch (error) {
        if (accepted) report({ error, snapshot: accepted });
      }
      rejectFirst?.(new Error('application-state-publication-closed-before-start'));
      rejectFirst = undefined;
      resolveFirst = undefined;
      if (accepted) publishObserved(true);
    }
    return sink
      .close({ timeoutMs, ...(bound.signal && { signal: bound.signal }) })
      .then(getStatus);
  };

  return {
    getStatus,
    close,
    start(): Promise<ApplicationPublisherStatus> {
      if (starting) return starting;
      starting = (async () => {
        if (closing) throw new Error('application-state-publisher-already-closed');
        // Parse the first protocol payload before subscribing or admitting any write.
        publish();
        try {
          unsubscribe = config.application.subscribe(() => {
            if (!closing) publishObserved();
          });
          await first;
        } catch (error) {
          if (!closing) await close();
          throw error;
        }
        if (!closing) {
          heartbeat = setInterval(() => {
            if (!closing) publishObserved(true);
          }, config.heartbeatIntervalMs);
          heartbeat.unref?.();
        }
        return getStatus();
      })();
      return starting;
    },
  };
}
