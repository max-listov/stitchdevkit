import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, sha256Hex } from '../../../src/canonical-json.ts';
import type { BuildAdmissionContext } from '../build/build-admission-contract.ts';
import {
  MAX_RELEASE_LOG_ARTIFACT_BYTES,
  RELEASE_LOG_RETENTION_DAYS,
  type ReleaseLogArtifactEvidence,
  ReleaseLogArtifactEvidenceSchema,
  type StageLogEntry,
} from '../release/log-artifact-contract.ts';
import {
  type CommandDiagnostic,
  emptyCommandDiagnostic,
  rememberCommandDiagnostic,
} from './command-diagnostic.ts';
import { operatorLine } from './command-output.ts';
import type {
  CommandWorkSummary,
  MeasuredCommandTiming,
  ReleaseStage,
} from './schema-core.ts';
import { serializeStageLogEntry } from './stage-log-entry.ts';
import { StageLogRedaction } from './stage-log-redaction.ts';

/**
 * The append-only stage log a release writes beside its attempt archive.
 *
 * The attempt file is rewritten atomically on every stage transition, so a
 * watcher cannot tail it; this JSONL grows monotonically and is the live feed
 * a mirror tails over SSH. Entries are born redacted: every environment-file
 * value of four characters or more is replaced before a byte reaches disk.
 * Independent stream buffers retain incomplete secrets before redaction.
 * Serialized output fragments include the UTF-8, JSON escaping and metadata
 * costs in the reader's entry budget.
 *
 * `hidden` marks command output an operator view may fold away; stage
 * transitions and failures stay visible. The verdict of a release never comes
 * from this log — attempts and receipts remain the only evidence.
 */
interface CommandTiming extends Omit<MeasuredCommandTiming, 'durationMs'> {
  durationMs?: number;
}

interface OpenCommandSpan {
  stage: string | null;
  command: string;
  startedAt: number;
  startedAtIso: string;
  guarded: boolean;
  executed: boolean;
  waitMs: number;
  outputCarry: Record<'stdout' | 'stderr', string>;
  diagnostic: CommandDiagnostic;
}

interface StageCapture {
  stage: ReleaseStage;
  transitionOrdinal: number;
  byteOffset: number;
  lines: string[];
  sourceBytes: number;
  truncated: boolean;
}

interface StageLogIdentity {
  invocationId: string;
  attemptId: string;
  sha: string;
}

// Space for command verdicts and tails remains after a noisy successful sibling fills output.
const OUTPUT_CAPTURE_RESERVE_BYTES = 262_144;
const MAX_OUTPUT_CARRY_BYTES = 32_768;
const OUTPUT_STREAMS: readonly ('stdout' | 'stderr')[] = ['stdout', 'stderr'];

export class StageLog {
  private queue: Promise<void> = Promise.resolve();
  private stage: string | null = null;
  private readonly redaction: StageLogRedaction;
  private readonly commandTimings: { timing: CommandTiming; executed: boolean }[] = [];
  private readonly openCommands = new Map<string, OpenCommandSpan>();
  private scheduledBytes = 0;
  private capture: StageCapture | null = null;
  /** A maintenance window of this attempt holds the service down now (`markOutage`). */
  outage = false;

  constructor(
    private readonly filePath: string,
    secrets: readonly string[],
    private readonly identity: StageLogIdentity | null = null,
  ) {
    this.redaction = new StageLogRedaction(secrets);
  }

  redact(text: string): string {
    return this.redaction.redact(text);
  }

  private append(
    entry: Omit<StageLogEntry, 'timestamp'>,
    redacted = false,
  ): StageLogEntry {
    const record: StageLogEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
      text: redacted ? entry.text : this.redact(entry.text),
    };
    if (
      record.type === 'output' &&
      record.commandId &&
      (record.stream === 'stdout' || record.stream === 'stderr')
    ) {
      const span = this.openCommands.get(record.commandId);
      if (span)
        rememberCommandDiagnostic(span.diagnostic, record.stream, `${record.text}\n`);
    }
    const serialized = serializeStageLogEntry(record);
    if (this.capture) {
      this.capture.sourceBytes += serialized.sourceBytes;
      if (serialized.truncated) this.capture.truncated = true;
    }
    for (const line of serialized.lines) this.appendLine(line, record.type);
    return record;
  }

  private appendLine(line: string, type: StageLogEntry['type']): void {
    const lineBytes = Buffer.byteLength(line);
    if (this.capture) {
      const capturedBytes = this.scheduledBytes - this.capture.byteOffset;
      const outputLimit = MAX_RELEASE_LOG_ARTIFACT_BYTES - OUTPUT_CAPTURE_RESERVE_BYTES;
      if (type === 'output' && capturedBytes + lineBytes > outputLimit) {
        this.capture.truncated = true;
        return;
      }
      this.capture.lines.push(line);
    }
    /*
     * Serialised, fire-and-forget: the log must never slow or fail a release.
     * A write error surfaces once on flush, not per line.
     */
    this.queue = this.queue.then(async () => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, line, { mode: 0o640 });
    });
    this.scheduledBytes += lineBytes;
  }

  commandFinished(commandId: string, exitCode: number | null, workMs?: number): void {
    const span = this.openCommands.get(commandId);
    if (!span) {
      throw new Error(`Stage log command lifecycle mismatch: ${commandId}`);
    }
    const finishedAt = new Date();
    for (const stream of OUTPUT_STREAMS) {
      const carry = span.outputCarry[stream];
      if (!carry) continue;
      this.append({
        type: 'output',
        stage: span.stage,
        text: carry,
        hidden: true,
        commandId,
        stream,
        fragment: false,
      });
    }
    const { waitMs } = span;
    const durationMs =
      workMs ??
      (span.guarded ? undefined : Math.max(0, finishedAt.getTime() - span.startedAt));
    this.commandTimings.push({
      executed: span.executed,
      timing: {
        stage: span.stage,
        command: this.redact(span.command),
        startedAt: span.startedAtIso,
        finishedAt: finishedAt.toISOString(),
        ...(durationMs === undefined ? {} : { durationMs }),
        waitMs,
        exitCode,
      },
    });
    this.openCommands.delete(commandId);
    if (!span.executed) return;
    this.append({
      type: 'command-finish',
      stage: span.stage,
      text: span.command,
      hidden: true,
      commandId,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(waitMs > 0 ? { waitMs } : {}),
      exitCode,
      ...(exitCode !== 0 && this.capture?.truncated
        ? { diagnostic: span.diagnostic }
        : {}),
      stream: 'engine',
      fragment: false,
    });
  }

  /** Sum execution after admission and queue time separately. Parallel commands can overlap. */
  stageCommandWork(stage: ReleaseStage): CommandWorkSummary {
    const timings = this.commandTimings.filter(({ timing }) => timing.stage === stage);
    const executed = timings.filter((command) => command.executed);
    const unmeasuredCount = executed.filter(
      ({ timing }) => timing.durationMs === undefined,
    ).length;
    return {
      count: executed.length,
      totalDurationMs: executed.reduce(
        (sum, { timing }) => sum + (timing.durationMs ?? 0),
        0,
      ),
      totalWaitMs: timings.reduce((sum, { timing }) => sum + timing.waitMs, 0),
      ...(unmeasuredCount > 0 ? { unmeasuredCount } : {}),
    };
  }

  /** The commands a stage finished, in the order they finished. */
  stageCommands(stage: ReleaseStage): string[] {
    return this.commandTimings
      .filter(({ executed, timing }) => executed && timing.stage === stage)
      .map(({ timing }) => timing.command);
  }

  /** Every finished command as the interval it occupied, wait included, with the wait named. */
  commandSpans(): { startedAtMs: number; finishedAtMs: number; waitMs: number }[] {
    return this.commandTimings.map(({ timing }) => ({
      startedAtMs: Date.parse(timing.startedAt),
      finishedAtMs: Date.parse(timing.finishedAt),
      waitMs: timing.waitMs,
    }));
  }

  slowestCommands(limit = 5): MeasuredCommandTiming[] {
    return this.commandTimings
      .flatMap(({ executed, timing }) => {
        const { durationMs } = timing;
        return executed && durationMs !== undefined ? [{ ...timing, durationMs }] : [];
      })
      .sort((left, right) => right.durationMs - left.durationMs)
      .slice(0, limit);
  }

  stageStarted(stage: ReleaseStage, label: string, transitionOrdinal: number): void {
    const running = this.openCommands.values().next().value;
    if (running) {
      throw new Error(`Stage started while command is running: ${running.command}`);
    }
    this.stage = stage;
    this.capture = {
      stage,
      transitionOrdinal,
      byteOffset: this.scheduledBytes,
      lines: [],
      sourceBytes: 0,
      truncated: false,
    };
    this.append({
      type: 'stage-start',
      stage,
      text: label,
      hidden: false,
      stream: 'engine',
      fragment: false,
    });
  }

  stageFinished(
    stage: ReleaseStage,
    durationMs: number,
  ): ReleaseLogArtifactEvidence | null {
    const running = this.openCommands.values().next().value;
    if (running) {
      throw new Error(`Stage finished while command is running: ${running.command}`);
    }
    const finished = this.append({
      type: 'stage-finish',
      stage,
      text: `${(durationMs / 1000).toFixed(1)}s`,
      hidden: false,
      stream: 'engine',
      fragment: false,
    });
    this.stage = null;
    const capture = this.capture;
    this.capture = null;
    if (!capture || capture.stage !== stage || !this.identity) return null;
    const bytes = capture.lines.join('');
    const byteLength = Buffer.byteLength(bytes);
    const evidenceIdentity = {
      invocationId: this.identity.invocationId,
      attemptId: this.identity.attemptId,
      sha: this.identity.sha,
      stage,
      transitionOrdinal: capture.transitionOrdinal,
    };
    if (byteLength === 0 || byteLength > MAX_RELEASE_LOG_ARTIFACT_BYTES) {
      return ReleaseLogArtifactEvidenceSchema.parse({
        status: 'capture-failed',
        ...evidenceIdentity,
        reason: 'artifact-oversized',
        observedAt: finished.timestamp,
      });
    }
    const artifactId = `release-log-${canonicalDigest(evidenceIdentity)}`;
    return ReleaseLogArtifactEvidenceSchema.parse({
      status: 'available',
      reference: {
        schemaVersion: 1,
        artifactId,
        ...evidenceIdentity,
        sha256: sha256Hex(bytes),
        byteOffset: capture.byteOffset,
        byteLength,
        lineCount: capture.lines.length,
        sourceBytes: capture.sourceBytes,
        truncated: capture.truncated,
        capturedAt: finished.timestamp,
        retentionDays: RELEASE_LOG_RETENTION_DAYS,
      },
    });
  }

  commandStarted(text: string, awaitsAdmission = false): string {
    const commandId = randomUUID();
    const startedAt = new Date();
    const span: OpenCommandSpan = {
      stage: this.stage,
      command: text,
      startedAt: startedAt.getTime(),
      startedAtIso: startedAt.toISOString(),
      guarded: awaitsAdmission,
      executed: !awaitsAdmission,
      waitMs: 0,
      outputCarry: { stdout: '', stderr: '' },
      diagnostic: emptyCommandDiagnostic(),
    };
    this.openCommands.set(commandId, span);
    if (span.executed) this.appendCommandStart(commandId, span);
    return commandId;
  }

  buildAdmission(buildAdmission: BuildAdmissionContext): string | null {
    const { commandId, notice } = buildAdmission;
    const span = this.openCommands.get(commandId);
    if (!span) throw new Error(`Stage log command lifecycle mismatch: ${commandId}`);
    const entry = this.append({
      type: 'evidence',
      stage: span.stage,
      text: span.command,
      buildAdmission,
      hidden: false,
      stream: 'engine',
      fragment: false,
    });
    if ('waitMs' in notice) span.waitMs = notice.waitMs;
    if (notice.status === 'admitted') {
      span.executed = true;
      this.appendCommandStart(commandId, span);
    }
    return entry.stage;
  }

  private appendCommandStart(commandId: string, span: OpenCommandSpan): void {
    this.append({
      type: 'command-start',
      stage: span.stage,
      text: span.command,
      hidden: false,
      commandId,
      stream: 'engine',
      fragment: false,
    });
  }

  output(commandId: string, text: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    if (!text) return;
    const span = this.openCommands.get(commandId);
    if (!span) {
      throw new Error(`Stage log command lifecycle mismatch: ${commandId}`);
    }
    span.outputCarry[stream] += text;
    const lastNewline = span.outputCarry[stream].lastIndexOf('\n');
    if (lastNewline >= 0) this.flushOutput(commandId, stream, lastNewline + 1, false);
    this.flushOversizedCarry(commandId, stream);
  }

  private flushOutput(
    commandId: string,
    stream: 'stdout' | 'stderr',
    end: number,
    fragment: boolean,
  ): number {
    const span = this.openCommands.get(commandId);
    if (!span) return 0;
    const safeEnd = this.redaction.prefixEnd(span.outputCarry[stream], end);
    if (safeEnd === 0) return 0;
    const prefix = span.outputCarry[stream].slice(0, safeEnd);
    span.outputCarry[stream] = span.outputCarry[stream].slice(safeEnd);
    const complete = !fragment && prefix.endsWith('\n');
    const text = complete ? prefix.slice(0, -1) : prefix;
    if (!text) return safeEnd;
    this.append({
      type: 'output',
      stage: span.stage,
      text,
      hidden: true,
      commandId,
      stream,
      fragment: !complete,
    });
    return safeEnd;
  }

  private flushOversizedCarry(commandId: string, stream: 'stdout' | 'stderr'): void {
    const span = this.openCommands.get(commandId);
    if (!span) return;
    while (Buffer.byteLength(span.outputCarry[stream]) > MAX_OUTPUT_CARRY_BYTES) {
      const end = span.outputCarry[stream].length - this.redaction.carryReserve;
      if (end <= 0) break;
      // A matching secret can span the proposed prefix; retain it until more input or command exit.
      if (this.flushOutput(commandId, stream, end, true) === 0) break;
    }
  }

  /** Record an engine-produced line alongside the captured command output. */
  evidence(text: string): void {
    this.appendEngine('evidence', text);
  }

  /** An evidence record together with the sentence the engine printed for it. */
  said(text: string, sentence: string): void {
    this.append({
      type: 'evidence',
      stage: this.stage,
      text,
      hidden: false,
      stream: 'engine',
      fragment: false,
      said: this.redact(sentence),
    });
  }

  /**
   * A structured record whose free text the engine redacted itself, serialised as it is: redacting
   * the JSON would turn a secret that spells `true` or a number into a record nobody can read.
   */
  engineRecord(record: Record<string, unknown>): void {
    this.appendEngine('evidence', JSON.stringify(record), true);
  }

  failure(text: string): void {
    this.appendEngine('failure', text);
  }

  /** A line of the engine's own, which an operator view never folds away. */
  private appendEngine(
    type: 'evidence' | 'failure',
    text: string,
    redacted = false,
  ): void {
    this.append(
      { type, stage: this.stage, text, hidden: false, stream: 'engine', fragment: false },
      redacted,
    );
  }

  async flush(): Promise<void> {
    for (const [commandId, span] of this.openCommands) {
      for (const stream of OUTPUT_STREAMS) {
        if (!span.outputCarry[stream]) continue;
        this.flushOutput(commandId, stream, span.outputCarry[stream].length, true);
      }
    }
    await this.queue;
  }
}

/* The release lock gives one production transaction, while async-local state also
 * keeps concurrent in-process fixtures and embedded callers from crossing streams. */
const stageLogStorage = new AsyncLocalStorage<StageLog | null>();

export function activateStageLog(log: StageLog): void {
  stageLogStorage.enterWith(log);
}

export function deactivateStageLog(): void {
  stageLogStorage.enterWith(null);
}

/**
 * Print an engine-produced line AND record it, because a reader looks in the
 * artifact and not at the terminal. A measurement printed only to stdout is a
 * measurement nobody can find afterwards, and a consumer grepping the receipt
 * for it read the absence as "the feature did not run". A record meant for a
 * reader of the artifact is printed as `said`, the sentence an operator reads.
 */
export function recordEngineEvidence(text: string, said = text): void {
  operatorLine(said);
  activeStageLog()?.said(text, said);
}

export function activeStageLog(): StageLog | null {
  return stageLogStorage.getStore() ?? null;
}
