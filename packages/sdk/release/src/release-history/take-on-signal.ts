import { setTimeout as sleep } from 'node:timers/promises';
import { createPathWatch } from '../../../src/path-watch.ts';

type Signal =
  | { readonly kind: 'event' | 'gap' }
  | {
      readonly kind: 'subscription';
      readonly frame: { readonly subscriptionState: 'opening' | 'ready' };
    }
  | { readonly kind: 'error'; readonly frame: unknown };

/** What a watch needs of a StitchWire client: the signals of one topic. */
export interface SignalWire {
  subscribe(
    request: { topic: string; lifecycle: true },
    options: { signal: AbortSignal },
  ): AsyncIterable<Signal>;
  close(): void;
}

const FIRST_RETRY_MS = 15_000;
const LONGEST_RETRY_MS = 10 * 60_000;

const why = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface Watch {
  readonly topic: string;
  readonly stop: AbortController;
}

export interface TakeOnSignalInput<Wire extends SignalWire> {
  /** The machines and the topic each one announces its releases on, as the setting says them now. */
  nodes: () => Readonly<Record<string, string>>;
  /** The files the setting lies in: it is read again when one of them changes. */
  settingFiles: readonly string[];
  connect: () => Promise<Wire>;
  /** Take what is new on the machine; it throws when the machine does not answer. */
  take: (node: string, wire: Wire) => Promise<unknown>;
  /** The machine did not answer. */
  lost: (node: string) => Promise<void>;
  report?: (line: string) => void;
  retryMs?: number;
}

/**
 * One connection to a machine: what is new there is taken once the subscription stands, and again at each
 * signal and each gap the wire says there was. Signals that come while it reads are one more reading. Nothing is
 * read by the clock. It ends by throwing, or with `signal`.
 */
async function listen<Wire extends SignalWire>(
  input: TakeOnSignalInput<Wire>,
  node: string,
  topic: string,
  signal: AbortSignal,
  heard: () => void,
): Promise<void> {
  const wire = await input.connect();
  const over = new AbortController();
  const until = AbortSignal.any([signal, over.signal]);
  let due = false;
  let wake = (): void => {};
  const ask = (): void => {
    due = true;
    wake();
  };
  until.addEventListener('abort', () => wake(), { once: true });
  const reading = (async () => {
    while (!until.aborted) {
      if (!due)
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (due || until.aborted) resolve();
        });
      if (until.aborted) return;
      due = false;
      await input.take(node, wire);
      heard();
    }
  })();
  const listening = (async () => {
    const feed = wire.subscribe({ topic, lifecycle: true }, { signal: until });
    for await (const item of feed) {
      if (item.kind === 'error')
        throw new Error(`${topic}: ${JSON.stringify(item.frame)}`);
      if (item.kind !== 'subscription' || item.frame.subscriptionState === 'ready') ask();
    }
    if (!until.aborted) throw new Error(`${topic}: the subscription ended`);
  })();
  try {
    await Promise.race([reading, listening]);
  } finally {
    over.abort();
    wire.close();
    await Promise.allSettled([reading, listening]);
  }
}

async function watch<Wire extends SignalWire>(
  input: TakeOnSignalInput<Wire>,
  node: string,
  topic: string,
  signal: AbortSignal,
): Promise<void> {
  const report = input.report ?? ((line: string) => console.error(line));
  const first = input.retryMs ?? FIRST_RETRY_MS;
  let wait = first;
  let said: string | null = null;
  while (!signal.aborted) {
    try {
      await listen(input, node, topic, signal, () => {
        wait = first;
        if (said !== null) report(`release-history-taken-again: ${node}`);
        said = null;
      });
    } catch (error) {
      if (signal.aborted) return;
      const reason = why(error);
      if (reason !== said) report(`release-history-not-taken: ${node}: ${reason}`);
      said = reason;
      await input
        .lost(node)
        .catch((cause: unknown) =>
          report(`release-history-not-settled: ${node}: ${why(cause)}`),
        );
      // tolerates: the end of the watch cuts the wait short, and the loop reads that itself.
      await sleep(wait, undefined, { signal, ref: false }).catch(() => {});
      wait = Math.min(wait * 2, LONGEST_RETRY_MS);
    }
  }
}

/** Keep the releases of the machines the setting names for as long as `lifetime` lasts. */
export function takeReleasesOnSignal<Wire extends SignalWire>(
  lifetime: AbortSignal,
  input: TakeOnSignalInput<Wire>,
): void {
  const report = input.report ?? ((line: string) => console.error(line));
  const watches = new Map<string, Watch>();
  let unreadable: string | null = null;
  const look = (): void => {
    let nodes: Readonly<Record<string, string>>;
    try {
      nodes = input.nodes();
      unreadable = null;
    } catch (error) {
      const reason = why(error);
      if (reason !== unreadable) report(`release-history-not-taken: ${reason}`);
      unreadable = reason;
      return;
    }
    for (const [node, { topic, stop }] of watches)
      if (nodes[node] !== topic) {
        stop.abort();
        watches.delete(node);
      }
    for (const [node, topic] of Object.entries(nodes)) {
      if (watches.has(node)) continue;
      const stop = new AbortController();
      watches.set(node, { topic, stop });
      void watch(input, node, topic, AbortSignal.any([lifetime, stop.signal]));
    }
  };
  if (lifetime.aborted) return;
  const setting = createPathWatch(look);
  lifetime.addEventListener('abort', setting.close, { once: true });
  const lose = (error: unknown): void =>
    report(`release-history-setting-not-followed: ${why(error)}`);
  void setting.failed.then(lose);
  look();
  void setting
    .update(input.settingFiles.map((file) => ({ path: file })))
    .then(look)
    .catch(lose);
}
