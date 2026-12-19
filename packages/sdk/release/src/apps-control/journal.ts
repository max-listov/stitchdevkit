import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { Actor } from '../../../src/actor.ts';
import { resolveActorAsync } from '../actor/resolve.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import { type SequencedJournal, sequencedJournal } from '../system/sequenced-journal.ts';
import {
  APPS_CONTROL_RECORD_SCHEMA,
  type AppsControlAction,
  type AppsControlOrigin,
  type AppsControlOutcome,
  type AppsControlRecord,
  AppsControlRecordSchema,
  type AppsControlSurface,
  type AppsControlTarget,
} from './contract.ts';

/** Where a node keeps its application control journal, under the host-apps state root. */
/* One journal per state root, so a reader keeps what it parsed while the files stand still. */
const appsControlJournals = new Map<string, SequencedJournal<AppsControlRecord>>();

export function appsControlJournal(
  stateRoot: string,
): SequencedJournal<AppsControlRecord> {
  const existing = appsControlJournals.get(stateRoot);
  if (existing) return existing;
  const journal = sequencedJournal<AppsControlRecord>({
    directory: path.join(stateRoot, 'apps-control'),
    schema: AppsControlRecordSchema,
    fileMode: 0o640,
    directoryMode: 0o750,
  });
  appsControlJournals.set(stateRoot, journal);
  return journal;
}

type Environment = Readonly<Record<string, string | undefined>>;

function present(value: string | undefined, max: number): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function accountName(): string | null {
  try {
    return present(os.userInfo().username, 128);
  } catch {
    // tolerates: an account the password database does not name is recorded by its uid alone.
    return null;
  }
}

/** The process that is asking, as this node sees it. */
function observeAppsControlOrigin(env: Environment = Bun.env): AppsControlOrigin {
  const ssh = present(env.SSH_CONNECTION, 512) ?? present(env.SSH_CLIENT, 512);
  let cwd: string | null = null;
  try {
    cwd = present(process.cwd(), 1_024);
  } catch {
    // tolerates: a working directory removed under the process is recorded as unknown.
    cwd = null;
  }
  return {
    host: present(os.hostname(), 256) ?? 'unknown',
    user: accountName(),
    uid: process.getuid?.() ?? null,
    pid: process.pid,
    cwd,
    terminal: Boolean(process.stdin.isTTY),
    sshClient: ssh?.split(/\s+/)[0] ?? null,
  };
}

/** A control journal that cannot record the request refuses it: nothing is changed unrecorded. */
export class AppsControlAuditUnwritable extends Error {
  readonly code = 'apps-control-audit-unwritable';
}

/** The code of a refusal DevKit raised on purpose (`code: 'dev-stand-…'`), or null for a failure. */
function refusalCode(error: unknown): string | null {
  if (!(error instanceof Error) || !('code' in error)) return null;
  const code = error.code;
  return typeof code === 'string' && /^[a-z][a-z0-9-]+$/.test(code) ? code : null;
}

/**
 * The words a refusal or failure is recorded and answered with: its code beside its message. A
 * `DevStandRunnerRefusal` already says its code in its message, so it is not said twice.
 */
export function refusalDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = refusalCode(error);
  return code === null || error instanceof DevStandRunnerRefusal
    ? message
    : `${code}: ${message}`;
}

export interface AppsControlRequest {
  readonly stateRoot: string;
  readonly action: AppsControlAction;
  readonly surface: AppsControlSurface;
  readonly target: AppsControlTarget;
  /** Who asked, when the caller knows it (a typed call names its caller); resolved otherwise. */
  readonly actor?: Actor;
  /** The StitchWire service that made a typed call, as the node verified it. */
  readonly caller?: string;
  readonly env?: Environment;
  readonly now?: () => Date;
}

/**
 * Run one control request and write it to the node's application control journal: `requested`
 * before `run` changes anything, `finished` with what `outcomeOf` reads from its result after.
 * Every surface that starts, stops, restarts or removes an application goes through this, so the
 * journal answers who did what, to which application, from where, and how it ended.
 */
export async function auditedAppsControl<Result>(
  request: AppsControlRequest,
  run: () => Promise<Result>,
  outcomeOf: (result: Result) => {
    readonly outcome: AppsControlOutcome;
    readonly detail?: string | undefined;
  },
): Promise<Result> {
  const now = request.now ?? (() => new Date());
  const env = request.env ?? Bun.env;
  const journal = appsControlJournal(request.stateRoot);
  const actor = request.actor ?? (await resolveActorAsync({ env }));
  const base: Pick<
    AppsControlRecord,
    | 'schema'
    | 'requestId'
    | 'action'
    | 'surface'
    | 'target'
    | 'actor'
    | 'origin'
    | 'caller'
  > = {
    schema: APPS_CONTROL_RECORD_SCHEMA,
    requestId: randomUUID(),
    action: request.action,
    surface: request.surface,
    target: request.target,
    actor,
    origin: observeAppsControlOrigin(env),
    caller: request.caller ?? null,
  };
  const startedAt = now();
  try {
    await journal.append({
      ...base,
      phase: 'requested',
      at: startedAt.toISOString(),
      outcome: null,
      detail: null,
      durationMs: null,
    });
  } catch (error) {
    throw new AppsControlAuditUnwritable(
      `refused: the control journal in ${journal.directory} cannot record this request (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const finish = async (outcome: AppsControlOutcome, detail: string | undefined) => {
    const finishedAt = now();
    // tolerates: the change is made; a lost `finished` line reads as a request that never answered.
    await journal
      .append({
        ...base,
        phase: 'finished',
        at: finishedAt.toISOString(),
        outcome,
        detail: detail ? detail.slice(0, 2_048) : null,
        durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      })
      .catch(() => undefined);
  };
  let result: Result;
  try {
    result = await run();
  } catch (error) {
    await finish(
      refusalCode(error) === null ? 'failed' : 'refused',
      refusalDetail(error),
    );
    throw error;
  }
  const read = outcomeOf(result);
  await finish(read.outcome, read.detail);
  return result;
}
