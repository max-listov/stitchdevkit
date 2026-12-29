import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import type { Actor } from '../../../src/actor.ts';
import {
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  type CommandEnvironment,
  declaredEnvironment,
} from '../../../src/command.ts';
import { tellingFailure } from '../../../src/run-failure.ts';
import {
  formatRunProgressActorEnvironment,
  formatRunProgressEnvironment,
  parseRunProgressActorEnvironment,
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ENVIRONMENT,
  type RunProgressKind,
  type RunProgressVisibility,
} from '../../../src/run-progress-contract.ts';
import { resolveStandaloneProgressContext } from '../../../src/run-progress-store.ts';
import type { RunFacts } from '../../../src/run-record.ts';
import { runNamedEnvironment } from '../process/run-process-names.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { NamedRunIdSchema, NodeNamedRunSchema } from './named-run-contract.ts';
import {
  NamedRunFailure,
  type NamedRunRecord,
  namedRunDirectory,
  namedRunOwnerStatus,
  namedRunSupported,
  readNamedRunRecord,
  registerNamedRun,
  sweepAbandonedNamedRuns,
} from './named-run-store.ts';
import { firstAndMoreTasks, type RunTasks } from './run-description.ts';
import { resolveRunActor } from './run-origin.ts';

export const NAMED_RUN_ENVIRONMENT = 'DEVKIT_NAMED_RUN';
const currentRun = new AsyncLocalStorage<string>();
/** It was asked who started the run, and the answer could not be read. */
const NOBODY_NAMED: Actor = { kind: 'unknown' };

export interface UnmanagedNodeRun {
  /** Ambient command environment with the parent ID for nested DevKit invocations. */
  readonly environment: CommandEnvironment;
}

/** Why a run inside an inherited parent ID stays unobserved instead of becoming an unrelated root. */
type SkippedNamedRun = { skipped: string };

async function prepareNamedRun(input: {
  directory: string;
  label: string;
  projectId?: string;
  ambientEnvironment: Readonly<Record<string, string | undefined>>;
}): Promise<NamedRunRecord | SkippedNamedRun> {
  const parentId =
    currentRun.getStore() ?? input.ambientEnvironment[NAMED_RUN_ENVIRONMENT];
  let parent: NamedRunRecord | null = null;
  if (parentId !== undefined) {
    const id = NamedRunIdSchema.safeParse(parentId);
    if (!id.success) return { skipped: `${NAMED_RUN_ENVIRONMENT} is not a run ID` };
    parent = await readNamedRunRecord(input.directory, id.data);
    // An inherited ID may outlive a killed wrapper. It never starts an unrelated root.
    if (parent === null) return { skipped: `parent run ${id.data} is not registered` };
    const parentOwner = await namedRunOwnerStatus(parent);
    if (parentOwner === 'gone') return { skipped: `parent run ${id.data} has ended` };
    if (parentOwner === 'unknown') throw new NamedRunFailure('process-unavailable');
  }
  const processIdentity = await observeProcessInstance(process.pid);
  if (processIdentity.state !== 'observed')
    throw new NamedRunFailure('process-unavailable', processIdentity.cause);
  const run = NodeNamedRunSchema.parse({
    id: randomUUID(),
    parentId: parent?.run.id ?? null,
    label: input.label,
    projectId:
      input.projectId ??
      (parent ? parent.run.projectId : await passportProjectOf(process.cwd())),
    startedAt: new Date().toISOString(),
    pid: process.pid,
  });
  return { schema: 'node-named-run/v1', run, process: processIdentity.instance };
}

export async function withNamedRun<T>(
  input: {
    label: string;
    projectId?: string;
    directory?: string;
    report?: (line: string) => void;
    ambientEnvironment?: Readonly<Record<string, string | undefined>>;
    kind?: RunProgressKind;
    /** The task the run is for, as the caller names it, or every one of them. */
    task?: RunTasks;
    facts?: RunFacts;
    /** Whether the answer of the action is a failure, which its observers are then told. */
    failed?: (value: T) => boolean;
  },
  action: (run: UnmanagedNodeRun) => Promise<T>,
): Promise<T> {
  const report = input.report ?? console.error;
  const ambient = await runNamedEnvironment({
    label: input.label,
    projectId: input.projectId ?? null,
    environment: input.ambientEnvironment ?? Bun.env,
    report,
  });
  const runAction = (
    id?: string,
    progress?: { root: string; visibility: RunProgressVisibility } | null,
    progressActor?: string | null,
  ) =>
    action({
      environment: declaredEnvironment({
        ...ambient,
        ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
        ...(id ? { [NAMED_RUN_ENVIRONMENT]: id } : {}),
        ...(id && progress
          ? {
              [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
                root: progress.root,
                runId: id,
                parentId: record.run.parentId,
                admissionId: null,
                namedRunId: id,
                label: record.run.label,
                project: record.run.projectId,
                scope: null,
                visibility: progress.visibility,
              }),
              ...(progressActor !== null && progressActor !== undefined
                ? { [RUN_PROGRESS_ACTOR_ENVIRONMENT]: progressActor }
                : {}),
            }
          : {}),
      }),
    });
  let directory: string;
  let record: NamedRunRecord;
  let release: () => Promise<void>;
  try {
    if (!namedRunSupported()) throw new NamedRunFailure('unsupported-platform');
    directory = input.directory ?? (await namedRunDirectory());
    const prepared = await prepareNamedRun({
      ...input,
      directory,
      ambientEnvironment: ambient,
    });
    if ('skipped' in prepared) {
      report(`→ named run observation skipped: ${prepared.skipped}`);
      return runAction();
    }
    record = prepared;
    release = await registerNamedRun(directory, record);
  } catch (error) {
    const reason = error instanceof NamedRunFailure ? error.reason : 'store-unreadable';
    const cause = error instanceof NamedRunFailure ? error.cause : error;
    report(
      `→ named run observation unavailable: ${reason}${cause instanceof Error ? ` (${cause.message})` : ''}`,
    );
    return runAction();
  }
  const id = record.run.id;
  let progressTarget: { root: string; visibility: RunProgressVisibility } | null = null;
  if (input.directory !== undefined) {
    progressTarget = {
      root: path.join(path.dirname(input.directory), 'run-progress'),
      visibility: 'private',
    };
  } else {
    try {
      const resolved = await resolveStandaloneProgressContext(ambient);
      if (resolved !== null) {
        progressTarget = { root: resolved.root, visibility: resolved.visibility };
      }
    } catch {
      // tolerates: progress root discovery failure leaves named run observation intact.
      progressTarget = null;
    }
  }
  let progressActor: Actor | null = null;
  let progressActorValue: string | null = null;
  if (progressTarget !== null) {
    const inheritedActor = parseRunProgressActorEnvironment(
      ambient[RUN_PROGRESS_ACTOR_ENVIRONMENT],
    );
    progressActor =
      inheritedActor ??
      (await resolveRunActor(
        input.ambientEnvironment !== undefined
          ? { env: input.ambientEnvironment }
          : undefined,
      )) ??
      NOBODY_NAMED;
    progressActorValue = formatRunProgressActorEnvironment(progressActor);
  }
  const maintenance =
    record.run.parentId === null
      ? sweepAbandonedNamedRuns(directory).catch(() => {
          // tolerates: maintenance may fail while the current run and the observation reader remain independent.
          report('→ named run observation could not reclaim abandoned records');
        })
      : undefined;
  try {
    return await tellingFailure(
      /* A wait is neither a failure to tell nor a time to compare the next one with. */
      progressTarget === null || input.kind === 'wait'
        ? null
        : {
            ...progressTarget,
            id,
            parentId: record.run.parentId,
            label: record.run.label,
            kind: input.kind ?? null,
            project: record.run.projectId,
            actor: progressActor,
            ...firstAndMoreTasks(input.task),
            ...input.facts,
            queuedAt: null,
            environment: ambient,
            cwd: process.cwd(),
            scopeUnit: null,
            startedAt: new Date(record.run.startedAt),
          },
      { failed: input.failed, report },
      () => currentRun.run(id, () => runAction(id, progressTarget, progressActorValue)),
    );
  } finally {
    await release().catch((error: unknown) => {
      report(
        `→ named run observation cleanup failed: ${error instanceof Error && 'code' in error ? String(error.code) : 'store-unreadable'}`,
      );
    });
    await maintenance;
  }
}
