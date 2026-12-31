import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { operatorLine } from '../engine/command-output.ts';
import {
  RELEASE_PROGRESS_HEARTBEAT_MS,
  RELEASE_PROGRESS_SCHEMA,
  RELEASE_PROGRESS_TEXT_MAX,
  type ReleaseProgressEvent,
  ReleaseProgressEventSchema,
  type ReleaseProgressNaming,
  type ReleaseProgressPhase,
} from './progress-contract.ts';
import { renderReleaseProgress } from './progress-render.ts';

/** An event as its producer states it; the stream adds its place, time and attempt. */
export type ReleaseProgressBody = ReleaseProgressEvent extends infer Event
  ? Event extends ReleaseProgressEvent
    ? Omit<Event, 'schema' | 'seq' | 'at' | 'invocationId' | 'phase'> & {
        phase?: ReleaseProgressPhase;
      }
    : never
  : never;

/** Text an event carries, bounded the way the schema bounds it. */
export function progressText(text: string): string {
  return text.length <= RELEASE_PROGRESS_TEXT_MAX
    ? text
    : `${text.slice(0, RELEASE_PROGRESS_TEXT_MAX - 1)}…`;
}

/**
 * The progress stream of one release attempt.
 *
 * Each event is validated and appended to the attempt's file as one line in
 * one write, so a reader tailing the file sees whole events in order. `emit`
 * also prints the event's line for the operator; `record` is for a producer
 * that prints its own line where its output is ordered (a command's echo
 * before the command's own output). Silence longer than the heartbeat period
 * is answered by a `heartbeat`, which proves this process is alive; the stream
 * ends with exactly one `attempt.finished`.
 */
export class ReleaseProgress {
  private seq = 0;
  private phase: ReleaseProgressPhase = 'plan';
  private stage: string | null = null;
  /** The steps that started and have not finished, innermost last; a heartbeat names it. */
  private readonly openSteps: string[] = [];
  private lastEventAt: number;
  private readonly startedAt: number;
  private heartbeat: ReturnType<typeof setTimeout> | null = null;
  private finished = false;
  private readonly watchers = new Set<(event: ReleaseProgressEvent) => void>();
  /** The first gate that failed, which is where the release stopped. */
  failedGate: Extract<ReleaseProgressEvent, { kind: 'gate.finished' }> | null = null;
  /** How this run named its product release, when it has one. */
  naming: { tag: string; naming: ReleaseProgressNaming } | null = null;

  constructor(
    readonly file: string,
    readonly invocationId: string,
    private readonly options: {
      write?: (line: string) => void;
      now?: () => number;
      heartbeatMs?: number;
    } = {},
  ) {
    this.startedAt = this.now();
    this.lastEventAt = this.startedAt;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** The phase later events belong to unless they name their own. */
  enter(phase: ReleaseProgressPhase): void {
    this.phase = phase;
  }

  get currentPhase(): ReleaseProgressPhase {
    return this.phase;
  }

  get closed(): boolean {
    return this.finished;
  }

  emit(body: ReleaseProgressBody): ReleaseProgressEvent {
    const event = this.record(body);
    const line = renderReleaseProgress(event);
    if (line !== null) (this.options.write ?? operatorLine)(line);
    return event;
  }

  record(body: ReleaseProgressBody): ReleaseProgressEvent {
    if (this.finished) throw new Error('release-progress-already-finished');
    const at = this.now();
    this.seq += 1;
    const event = ReleaseProgressEventSchema.parse({
      ...body,
      schema: RELEASE_PROGRESS_SCHEMA,
      seq: this.seq,
      at: new Date(at).toISOString(),
      invocationId: this.invocationId,
      phase: body.phase ?? this.phase,
    });
    appendFileSync(this.file, `${JSON.stringify(event)}\n`, { mode: 0o640 });
    this.lastEventAt = at;
    this.observe(event);
    for (const watcher of this.watchers) watcher(event);
    if (this.finished) this.stopHeartbeat();
    else this.scheduleHeartbeat();
    return event;
  }

  /** Hear every event from now on, after it was written; answers with how to stop. A watcher must not throw. */
  watch(watcher: (event: ReleaseProgressEvent) => void): () => void {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  }

  /** What the stream remembers of an event, whether it was just written or read back. */
  private observe(event: ReleaseProgressEvent): void {
    this.seq = event.seq;
    if ('stage' in event && event.kind !== 'heartbeat') this.stage = event.stage;
    if (event.kind === 'step.started') this.openSteps.push(event.step);
    if (event.kind === 'step.finished') {
      const open = this.openSteps.lastIndexOf(event.step);
      if (open !== -1) this.openSteps.splice(open, 1);
    }
    if (event.kind === 'stage.started' || event.kind === 'stage.finished')
      this.openSteps.length = 0;
    if (event.kind === 'gate.finished' && event.outcome === 'failed')
      this.failedGate ??= event;
    if (event.kind === 'release.named')
      this.naming = { tag: event.tag, naming: event.naming };
    if (event.kind === 'attempt.finished') this.finished = true;
  }

  /**
   * The stream of an attempt as its file holds it, to be continued: `deploy result` closes the
   * stream of an operator that ended before it could. Null when the attempt left no stream.
   */
  static resume(
    file: string,
    invocationId: string,
    options: ConstructorParameters<typeof ReleaseProgress>[2] = {},
  ): ReleaseProgress | null {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const progress = new ReleaseProgress(file, invocationId, options);
    for (const line of text.split('\n')) {
      if (!line) continue;
      const event = ReleaseProgressEventSchema.parse(JSON.parse(line));
      if (event.invocationId !== invocationId)
        throw new Error('release-progress-invocation-mismatch');
      progress.observe(event);
      progress.phase = event.phase;
    }
    return progress;
  }

  private scheduleHeartbeat(): void {
    this.stopHeartbeat();
    const period = this.options.heartbeatMs ?? RELEASE_PROGRESS_HEARTBEAT_MS;
    this.heartbeat = setTimeout(() => {
      const now = this.now();
      this.record({
        kind: 'heartbeat',
        stage: this.stage,
        elapsedMs: Math.max(0, now - this.startedAt),
        sinceLastEventMs: Math.max(0, now - this.lastEventAt),
        ...(this.openSteps.length === 0 ? {} : { step: this.openSteps.at(-1) }),
      });
    }, period);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) clearTimeout(this.heartbeat);
    this.heartbeat = null;
  }

  /**
   * The file a gate's output is copied into, beside the stream: a failed gate's
   * event points into it, so a reader opens the end of one gate's output instead
   * of searching the whole terminal log for it.
   */
  gateOutputFile(gate: string): string {
    const directory = `${this.file.replace(/\.ndjson$/, '')}.gates`;
    mkdirSync(directory, { recursive: true, mode: 0o750 });
    return path.join(directory, `${gate.replace(/[^A-Za-z0-9._-]/g, '_')}.log`);
  }

  /** Milliseconds since the stream began, for the terminal event. */
  elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  /** Stop the heartbeat of a stream its owner abandons without a terminal event. */
  dispose(): void {
    this.stopHeartbeat();
  }
}

const progressStorage = new AsyncLocalStorage<ReleaseProgress>();

/** Run `action` with `progress` as the stream every producer inside it reports to. */
export function withReleaseProgress<T>(progress: ReleaseProgress, action: () => T): T {
  return progressStorage.run(progress, action);
}

/**
 * Run `action` reporting to no stream: work an operator does around an attempt rather than as part
 * of it — telling a journal about an earlier release, or about this one after its stream closed —
 * is not an event of the attempt, and a closed stream refuses every event anyway.
 */
export function outsideReleaseProgress<T>(action: () => T): T {
  return progressStorage.exit(action);
}

export function activeReleaseProgress(): ReleaseProgress | null {
  return progressStorage.getStore() ?? null;
}
