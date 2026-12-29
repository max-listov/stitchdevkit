import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { declaredEnvironment, runFiniteCommand } from '../../../src/command.ts';
import type { ReloadSettings } from './reload-contract.ts';
import { freePort, openRelay, type Relay } from './reload-relay.ts';
import { sourcesNow } from './reload-sources.ts';

/** Sources written without a pause are taken as they are after this many quiet times. */
const LONGEST_WAIT_IN_QUIET_TIMES = 10;
const ASK_EVERY_MS = 100;

/** One copy of the program, on a port of its own. */
interface Copy {
  readonly port: number;
  readonly ended: Promise<string>;
  /** Whether it has ended, without waiting for it. */
  over(): boolean;
  stop(): Promise<void>;
}

export interface ReloadInput {
  readonly settings: ReloadSettings;
  /** The program and its arguments. */
  readonly argv: readonly [string, ...string[]];
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** A program that served for less is not started again here: the service manager slows such restarts down. */
  readonly servedLongEnoughMs: number;
  readonly signal: AbortSignal;
  readonly say: (line: string) => void;
}

async function startCopy(input: ReloadInput, host: string): Promise<Copy> {
  const { settings } = input;
  const port = await freePort(host);
  const stopping = new AbortController();
  const stopped = AbortSignal.any([stopping.signal, input.signal]);
  let over = false;
  const ended = runFiniteCommand({
    argv: input.argv,
    environment: declaredEnvironment({
      ...input.environment,
      [settings.portVariable]: String(port),
    }),
    output: 'inherit',
    descendants: 'terminate-after-leader',
    ownerLoss: 'terminate',
    stop: { target: 'group', graceMs: settings.stopTimeoutMs },
    signal: stopped,
  })
    .then(
      ({ exitCode, signal }) => (signal === null ? `exit ${exitCode}` : `${signal}`),
      (error: unknown) =>
        stopped.aborted
          ? 'stopped'
          : error instanceof Error
            ? error.message
            : String(error),
    )
    .finally(() => {
      over = true;
    });
  return {
    port,
    ended,
    over: () => over,
    stop: async () => {
      stopping.abort();
      await ended;
    },
  };
}

/** `null` once the copy answers its readiness, or why it does not. */
async function whyNotReady(copy: Copy, input: ReloadInput): Promise<string | null> {
  const { url, timeoutMs, headers } = input.settings.readiness;
  const address = new URL(url);
  address.port = String(copy.port);
  const until = performance.now() + timeoutMs;
  let last = 'no answer';
  while (performance.now() < until) {
    if (copy.over()) return `it ended: ${await copy.ended}`;
    try {
      const response = await fetch(address, {
        ...(headers === undefined ? {} : { headers }),
        redirect: 'manual',
        signal: AbortSignal.any([input.signal, AbortSignal.timeout(5_000)]),
      });
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 400) return null;
      last = `it answered ${response.status}`;
    } catch (error) {
      /* tolerates: a program that starts does not listen yet; the time of its readiness bounds the asking. */
      input.signal.throwIfAborted();
      last = error instanceof Error ? error.message : String(error);
    }
    await sleepAbortable(ASK_EVERY_MS, input.signal);
  }
  return `not ready within ${timeoutMs} ms: ${last}`;
}

/**
 * Stop a copy that no longer serves. Many programs end at once when told to, so the requests it has are waited for
 * first, for as long as a stop may take: an open WebSocket that keeps asking would hold it for ever.
 */
async function letGo(copy: Copy, relay: Relay, input: ReloadInput): Promise<void> {
  const until = performance.now() + input.settings.stopTimeoutMs;
  while (!copy.over() && relay.answering(copy.port) && performance.now() < until)
    await sleepAbortable(ASK_EVERY_MS, input.signal);
  await copy.stop();
}

/** Wait until the sources differ from `tried` and rest, or until `serving` ends. */
async function nextSources(
  tried: string,
  serving: Copy,
  input: ReloadInput,
): Promise<string> {
  const { watch, quietMs } = input.settings;
  let seen = tried;
  let since = 0;
  for (;;) {
    await Promise.race([sleepAbortable(quietMs, input.signal), serving.ended]);
    input.signal.throwIfAborted();
    const now = sourcesNow(watch);
    if (serving.over()) return now;
    if (now === tried) {
      seen = tried;
      continue;
    }
    if (seen === tried) since = performance.now();
    if (
      now === seen ||
      performance.now() - since >= quietMs * LONGEST_WAIT_IN_QUIET_TIMES
    )
      return now;
    seen = now;
  }
}

/**
 * Keep a program answering on its port while its sources change. A copy with the new sources starts beside the
 * one that serves; requests go to it once it is ready, and only then the earlier one is stopped. A copy that does
 * not become ready is dropped, and the one that serves goes on. The answer is the exit code: 1 when nothing
 * serves, so that the service manager starts all of it again.
 */
export async function keepAnswering(input: ReloadInput): Promise<number> {
  const { settings, signal, say } = input;
  const address = new URL(settings.readiness.url);
  const host = address.hostname.replace(/^\[|\]$/g, '');
  let relay: Relay | null = null;
  let serving: Copy | null = null;
  let starting: Copy | null = null;
  try {
    let sources = sourcesNow(settings.watch);
    for (;;) {
      const began = performance.now();
      starting = await startCopy(input, host);
      const refused = await whyNotReady(starting, input);
      if (refused !== null) {
        await starting.stop();
        starting = null;
        if (serving === null || serving.over()) {
          say(`the program did not start, and nothing serves: ${refused}`);
          return 1;
        }
        say(`the new code did not start, the earlier copy goes on serving: ${refused}`);
      } else {
        const ready: Copy = starting;
        const before = serving;
        serving = ready;
        starting = null;
        const servesOn: Relay =
          relay ??
          (await openRelay({ host, port: Number(address.port), to: ready.port }));
        relay = servesOn;
        servesOn.to(ready.port);
        void ready.ended.then(() => {
          if (serving === ready) servesOn.to(null);
        });
        say(
          `${before === null ? 'serving' : 'serving the new code'} after ${Math.round(performance.now() - began)} ms`,
        );
        if (before !== null) await letGo(before, servesOn, input);
      }
      const since = performance.now();
      sources = await nextSources(sources, serving, input);
      if (!serving.over()) continue;
      say(`the program ended by itself: ${await serving.ended}`);
      if (performance.now() - since < input.servedLongEnoughMs) return 1;
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    return 0;
  } finally {
    relay?.close();
    await Promise.all([starting?.stop(), serving?.stop()]);
  }
}
