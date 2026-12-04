import { lstat, utimes } from 'node:fs/promises';
import { sleepAbortable } from '../abortable-sleep.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../command.ts';
import { isMissing } from '../fs-presence.ts';
import type {
  BatchLandCommandObserver,
  BatchLandHttpObserver,
  BatchLandObservation,
  BatchLandObserver,
  BatchLandObserverStatus,
  BatchLandTouchRecord,
} from './contract.ts';
import { inspectContainedPath } from './paths.ts';

const DEFAULT_HTTP_OBSERVER_TIMEOUT_MS = 10_000;
const DEFAULT_HTTP_OBSERVER_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_COMMAND_OBSERVER_TIMEOUT_MS = 30_000;
const DEFAULT_COMMAND_OBSERVER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_RETOUCH_DELAY_MS = 50;
const DEFAULT_MAX_RETOUCH_ATTEMPTS = 3;

interface ProbeAttemptResult {
  readonly confirmed: boolean;
  readonly statusCode?: number;
  readonly exitCode?: number | null;
  readonly detail: string;
}

/**
 * Advance `mtime` strictly monotonically on every contained regular file in `writeOrder`.
 *
 * Uses `Math.max(Date.now(), Math.trunc(before.mtimeMs) + 1)` so rapid back-to-back writes
 * and retouches always produce a strictly larger modification timestamp for file watchers.
 * Skips entries that disappeared or ceased to be contained regular files so post-rollback
 * or retouch races never discard a completed `BatchLandReport`.
 */
export async function touchWrittenFiles(
  checkoutRoot: string,
  writeOrder: readonly string[],
  pass: number,
): Promise<BatchLandTouchRecord[]> {
  const touched: BatchLandTouchRecord[] = [];
  for (const relativePath of writeOrder) {
    const inspected = await inspectContainedPath(checkoutRoot, relativePath);
    if (inspected.status !== 'present') continue;
    const nextMs = Math.max(Date.now(), Math.trunc(inspected.stat.mtimeMs) + 1);
    const seconds = nextMs / 1000;
    try {
      await utimes(inspected.absolutePath, seconds, seconds);
      const after = await lstat(inspected.absolutePath);
      touched.push({ path: relativePath, pass, mtimeMs: after.mtimeMs });
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
  }
  return touched;
}

function checkTextExpectations(
  text: string,
  expectNeedles: readonly string[] | undefined,
  forbidNeedles: readonly string[] | undefined,
): string | null {
  for (const needle of expectNeedles ?? []) {
    if (!text.includes(needle)) return `missing expected text "${needle}"`;
  }
  for (const needle of forbidNeedles ?? []) {
    if (text.includes(needle)) return `matched forbidden text "${needle}"`;
  }
  return null;
}

async function readBoundedResponseText(
  response: Response,
  maxBodyBytes: number,
): Promise<
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly detail: string }
> {
  const reader = response.body?.getReader();
  if (reader === undefined) return { ok: true, text: '' };
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBodyBytes) {
        // tolerates: stream cancel errors after the response body already exceeded maxBodyBytes.
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          detail: `HTTP response exceeded maxBodyBytes (${maxBodyBytes})`,
        };
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8', { fatal: false }).decode(merged) };
}

async function probeHttpObserver(
  observer: BatchLandHttpObserver,
  callerSignal: AbortSignal | undefined,
): Promise<ProbeAttemptResult> {
  const timeoutMs = observer.timeoutMs ?? DEFAULT_HTTP_OBSERVER_TIMEOUT_MS;
  const maxBodyBytes = observer.maxBodyBytes ?? DEFAULT_HTTP_OBSERVER_MAX_BODY_BYTES;
  const requestSignal =
    callerSignal !== undefined
      ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

  let response: Response;
  try {
    response = await fetch(observer.url, {
      method: 'GET',
      headers: { 'Cache-Control': 'no-cache' },
      cache: 'no-store',
      signal: requestSignal,
    });
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return { confirmed: false, detail: `HTTP request failed: ${reason}` };
  }

  const statusMatches =
    observer.expectedStatus !== undefined
      ? response.status === observer.expectedStatus
      : response.status >= 200 && response.status < 300;
  if (!statusMatches) {
    // tolerates: body stream cancellation failures when discarding a non-matching HTTP status.
    await response.body?.cancel().catch(() => undefined);
    const expectedLabel =
      observer.expectedStatus !== undefined ? String(observer.expectedStatus) : '2xx';
    return {
      confirmed: false,
      statusCode: response.status,
      detail: `HTTP status ${response.status} did not match expected ${expectedLabel}`,
    };
  }

  if (observer.contentTypeIncludes !== undefined) {
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes(observer.contentTypeIncludes.toLowerCase())) {
      // tolerates: body stream cancellation failures when discarding an unexpected Content-Type.
      await response.body?.cancel().catch(() => undefined);
      return {
        confirmed: false,
        statusCode: response.status,
        detail: `Content-Type "${contentType}" did not include "${observer.contentTypeIncludes}"`,
      };
    }
  }

  let body: Awaited<ReturnType<typeof readBoundedResponseText>>;
  try {
    body = await readBoundedResponseText(response, maxBodyBytes);
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      confirmed: false,
      statusCode: response.status,
      detail: `HTTP ${response.status} body read failed: ${reason}`,
    };
  }
  if (!body.ok) {
    return {
      confirmed: false,
      statusCode: response.status,
      detail: body.detail,
    };
  }

  const mismatch = checkTextExpectations(body.text, observer.expect, observer.forbid);
  if (mismatch !== null) {
    return {
      confirmed: false,
      statusCode: response.status,
      detail: `HTTP ${response.status} body check failed: ${mismatch}`,
    };
  }
  return {
    confirmed: true,
    statusCode: response.status,
    detail: `HTTP ${response.status} confirmed`,
  };
}

async function probeCommandObserver(
  observer: BatchLandCommandObserver,
  checkoutRoot: string,
  callerSignal: AbortSignal | undefined,
): Promise<ProbeAttemptResult> {
  const timeoutMs = observer.timeoutMs ?? DEFAULT_COMMAND_OBSERVER_TIMEOUT_MS;
  try {
    const outcome = await runFiniteCommand({
      argv: observer.argv,
      cwd: checkoutRoot,
      environment: ambientEnvironmentWithoutInspector(),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: DEFAULT_COMMAND_OBSERVER_MAX_OUTPUT_BYTES } },
      timeoutMs,
      ...(callerSignal === undefined ? {} : { signal: callerSignal }),
    });
    if (outcome.exitCode !== 0) {
      const how =
        outcome.exitCode === null
          ? `signal ${outcome.signal ?? 'unknown'}`
          : `exit ${outcome.exitCode}`;
      return {
        confirmed: false,
        exitCode: outcome.exitCode,
        detail: `observer command failed (${how})`,
      };
    }
    const stdoutText = commandText(outcome, 'stdout', {
      trim: false,
      invalid: 'replace',
    });
    const stderrText = commandText(outcome, 'stderr', {
      trim: false,
      invalid: 'replace',
    });
    const combinedOutput =
      stderrText.length > 0 ? `${stdoutText}\n${stderrText}` : stdoutText;
    const mismatch = checkTextExpectations(
      combinedOutput,
      observer.expect,
      observer.forbid,
    );
    if (mismatch !== null) {
      return {
        confirmed: false,
        exitCode: outcome.exitCode,
        detail: `observer command output check failed: ${mismatch}`,
      };
    }
    return {
      confirmed: true,
      exitCode: outcome.exitCode,
      detail: 'observer command exited 0 and matched expectations',
    };
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    return {
      confirmed: false,
      exitCode: null,
      detail: `observer command failed to execute: ${reason}`,
    };
  }
}

function observerTargetLabel(observer: BatchLandObserver): string {
  return observer.kind === 'http' ? observer.url : observer.argv.join(' ');
}

function probeObserver(
  observer: BatchLandObserver,
  checkoutRoot: string,
  callerSignal: AbortSignal | undefined,
): Promise<ProbeAttemptResult> {
  return observer.kind === 'http'
    ? probeHttpObserver(observer, callerSignal)
    : probeCommandObserver(observer, checkoutRoot, callerSignal);
}

export interface VerifyObserversOptions {
  readonly checkoutRoot: string;
  readonly writeOrder: readonly string[];
  readonly observers: readonly BatchLandObserver[];
  readonly initialTouched: readonly BatchLandTouchRecord[];
  readonly retouchDelayMs?: number;
  readonly maxRetouchAttempts?: number;
  readonly signal?: AbortSignal;
}

export interface VerifyObserversResult {
  readonly observerStatus: BatchLandObserverStatus;
  readonly retouchedAfterMiss: boolean;
  readonly observations: BatchLandObservation[];
  readonly touched: BatchLandTouchRecord[];
}

/**
 * Probe all configured observers after landing; on any miss, wait `retouchDelayMs`,
 * run another strictly monotonic `utimes` pass in `writeOrder`, and re-probe up to
 * `maxRetouchAttempts` times.
 */
export async function verifyObserversWithRetouch(
  options: VerifyObserversOptions,
): Promise<VerifyObserversResult> {
  const touched: BatchLandTouchRecord[] = [...options.initialTouched];
  if (options.observers.length === 0) {
    return {
      observerStatus: 'not-configured',
      retouchedAfterMiss: false,
      observations: [],
      touched,
    };
  }

  const retouchDelayMs = options.retouchDelayMs ?? DEFAULT_RETOUCH_DELAY_MS;
  const maxRetouchAttempts = options.maxRetouchAttempts ?? DEFAULT_MAX_RETOUCH_ATTEMPTS;

  interface ObserverTracker {
    readonly observer: BatchLandObserver;
    attempts: number;
    missedBefore: boolean;
    last: ProbeAttemptResult | null;
  }

  const trackers: ObserverTracker[] = options.observers.map((observer) => ({
    observer,
    attempts: 0,
    missedBefore: false,
    last: null,
  }));

  const runProbeRound = async (): Promise<boolean> => {
    let allConfirmed = true;
    for (const tracker of trackers) {
      const result = await probeObserver(
        tracker.observer,
        options.checkoutRoot,
        options.signal,
      );
      tracker.attempts += 1;
      tracker.last = result;
      if (!result.confirmed) {
        tracker.missedBefore = true;
        allConfirmed = false;
      }
    }
    return allConfirmed;
  };

  let allConfirmed = await runProbeRound();
  for (let retry = 1; !allConfirmed && retry <= maxRetouchAttempts; retry += 1) {
    await sleepAbortable(retouchDelayMs, options.signal);
    const passTouched = await touchWrittenFiles(
      options.checkoutRoot,
      options.writeOrder,
      retry + 1,
    );
    touched.push(...passTouched);
    allConfirmed = await runProbeRound();
  }

  const observations: BatchLandObservation[] = trackers.map((tracker) => {
    const last = tracker.last ?? { confirmed: false, detail: 'observer did not run' };
    return {
      kind: tracker.observer.kind,
      target: observerTargetLabel(tracker.observer),
      confirmed: last.confirmed,
      attempts: tracker.attempts,
      retouchedAfterMiss: last.confirmed && tracker.missedBefore,
      ...(last.statusCode === undefined ? {} : { statusCode: last.statusCode }),
      ...(last.exitCode === undefined ? {} : { exitCode: last.exitCode }),
      detail: last.detail,
    };
  });

  return {
    observerStatus: allConfirmed ? 'confirmed' : 'failed',
    retouchedAfterMiss:
      allConfirmed && observations.some((entry) => entry.retouchedAfterMiss),
    observations,
    touched,
  };
}
