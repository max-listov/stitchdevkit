import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { Actor } from '../../src/actor.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import {
  formatRunProgressActorEnvironment,
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ACTOR_SCHEMA,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
  RUN_PROGRESS_SCHEMA,
  RunProgressCurrentStepSchema,
  RunProgressKindSchema,
  RunProgressPreviousSuccessSchema,
  RunProgressScopeSchema,
  RunProgressStatusSchema,
  RunProgressStepSchema,
} from '../../src/run-progress-contract.ts';
import { sweepExpiredRunProgress } from '../../src/run-progress-files.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../src/wire-primitives.ts';
import { runStepPlanInNodePlace } from '../src/node/run-step-plan.ts';
import { readNodeRunProgress } from '../src/run/node-progress.ts';

const tempRoot = temporaryRoots();

// Frozen strict run-progress/v1 schemas matching older DevKit versions on mixed-generation nodes
// (must NOT fail on unknown keys inside `<id>.json` or `DEVKIT_RUN_PROGRESS`).
const FrozenLegacyNodeRunProgressSchema = z.strictObject({
  id: z.uuid(),
  parentId: z.uuid().nullable(),
  admissionId: z.uuid().nullable(),
  namedRunId: z.uuid().nullable(),
  scope: RunProgressScopeSchema.nullable(),
  project: z.string().min(1).max(200).nullable(),
  cwd: z.string().min(1).max(4096).nullable().optional(),
  label: z.string().min(1).max(200),
  kind: RunProgressKindSchema,
  pid: z
    .int()
    .min(1)
    .max(2 ** 31 - 1),
  planDigest: Sha256HexSchema,
  status: RunProgressStatusSchema,
  startedAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema.nullable(),
  durationMs: z.int().min(0).nullable(),
  totalSteps: z.int().min(1),
  totalWaves: z.int().min(1),
  completedSteps: z.int().min(0),
  currentStep: RunProgressCurrentStepSchema.nullable(),
  failedStep: z.string().min(1).max(200).nullable(),
  steps: z.array(RunProgressStepSchema).min(1),
  previousSuccess: RunProgressPreviousSuccessSchema.nullable(),
});

const FrozenLegacyRunProgressFileSchema = z.strictObject({
  schema: z.literal(RUN_PROGRESS_SCHEMA),
  process: ProcessInstanceSchema,
  progress: FrozenLegacyNodeRunProgressSchema,
});

const FrozenLegacyRunProgressEnvSchema = z.strictObject({
  root: z.string().min(1),
  runId: z.uuid().nullable(),
  parentId: z.uuid().nullable(),
  admissionId: z.uuid().nullable(),
  namedRunId: z.uuid().nullable(),
  label: z.string().min(1).max(200).nullable(),
  project: z.string().min(1).max(200).nullable(),
  scope: RunProgressScopeSchema.nullable(),
  visibility: z.enum(['group', 'private']),
});

async function createProgressNodeFixture(): Promise<{
  root: string;
  profileFile: string;
  progressRoot: string;
}> {
  const root = await tempRoot('run-progress-actor-');
  const etcDir = path.join(root, 'etc');
  const stateRoot = path.join(root, 'state');
  const progressRoot = path.join(stateRoot, 'run-progress');
  await mkdir(etcDir, { recursive: true });
  await mkdir(progressRoot, { recursive: true });
  const profileFile = path.join(etcDir, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'development',
      stateRoot,
    })}\n`,
  );
  await writeFile(
    path.join(etcDir, 'run-envelope.json'),
    `${JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 2048, cpuPercent: 400, scratchMb: 512 },
        concurrentRuns: 1,
        admissionRoot: stateRoot,
      },
    })}\n`,
  );
  return { root, profileFile, progressRoot };
}

describe('run-progress actor dot-sidecar and mixed-generation compatibility', () => {
  test('persists actor in .actors/<id>.json for running and finished runs, keeps <id>.json legacy-strict, and says an unknown actor', async () => {
    const { profileFile, progressRoot } = await createProgressNodeFixture();
    const expectedActor: Actor = {
      kind: 'agent',
      harness: 'Codex',
      model: 'synthetic-model-1',
      address: '01900000-0000-7000-8000-000000000010',
      title: 'Workspace Progress Test',
    };

    const session = await openRunProgress({
      kind: 'gate',
      label: 'actor-gate',
      project: 'demo-project',
      steps: [{ name: 'unit', wave: 1 }],
      progressRoot,
      visibility: 'group',
      environment: {},
      actor: expectedActor,
    });
    expect(session.id).not.toBeNull();
    if (session.id === null) return;

    // Disk `<id>.json` and child `DEVKIT_RUN_PROGRESS` stay strictly compatible with frozen legacy parsers.
    const rawProgressFile = JSON.parse(
      await readFile(path.join(progressRoot, `${session.id}.json`), 'utf8'),
    );
    expect('actor' in rawProgressFile.progress).toBe(false);
    expect(FrozenLegacyRunProgressFileSchema.safeParse(rawProgressFile).success).toBe(
      true,
    );

    const childEnv = session.childEnvironment();
    expect(
      FrozenLegacyRunProgressEnvSchema.safeParse(
        JSON.parse(childEnv[RUN_PROGRESS_ENVIRONMENT] ?? ''),
      ).success,
    ).toBe(true);
    expect(childEnv[RUN_PROGRESS_ACTOR_ENVIRONMENT]).toBe(
      formatRunProgressActorEnvironment(expectedActor),
    );

    // Sidecar exists under `.actors/<id>.json` with `run-progress-actor/v1`.
    const sidecarPath = path.join(progressRoot, '.actors', `${session.id}.json`);
    const sidecarRaw = JSON.parse(await readFile(sidecarPath, 'utf8'));
    expect(sidecarRaw).toEqual({
      schema: RUN_PROGRESS_ACTOR_SCHEMA,
      id: session.id,
      actor: expectedActor,
    });
    const sidecarStatBefore = await stat(sidecarPath);

    // Running snapshot carries `actor`.
    const runningSnap = await readNodeRunProgress({ profileFile });
    expect(runningSnap.status).toBe('ok');
    if (runningSnap.status !== 'ok') return;
    expect(runningSnap.runs.find((run) => run.id === session.id)?.actor).toEqual(
      expectedActor,
    );

    // Ticks (`startStep`, `finishStep`, `finish`) do not rewrite the actor sidecar.
    await session.startStep('unit');
    await session.finishStep('unit', 'passed');
    await session.finish('passed');
    const sidecarStatAfter = await stat(sidecarPath);
    expect(sidecarStatAfter.ino).toBe(sidecarStatBefore.ino);
    expect(sidecarStatAfter.mtimeMs).toBe(sidecarStatBefore.mtimeMs);

    // Finished snapshot still carries `actor`.
    const finishedSnap = await readNodeRunProgress({ profileFile });
    expect(finishedSnap.status).toBe('ok');
    if (finishedSnap.status !== 'ok') return;
    const finishedRun = finishedSnap.runs.find((run) => run.id === session.id);
    expect(finishedRun?.status).toBe('passed');
    expect(finishedRun?.actor).toEqual(expectedActor);

    // An unknown actor is an answer and is written: a run without a file has lost its name.
    const unknownSession = await openRunProgress({
      kind: 'test',
      label: 'unknown-actor-run',
      project: 'demo-project',
      steps: [{ name: 'only', wave: 1 }],
      progressRoot,
      visibility: 'group',
      environment: {},
      actor: { kind: 'unknown' },
    });
    expect(unknownSession.id).not.toBeNull();
    if (unknownSession.id !== null) {
      expect(
        await Bun.file(
          path.join(progressRoot, '.actors', `${unknownSession.id}.json`),
        ).exists(),
      ).toBe(true);
      expect(unknownSession.childEnvironment()[RUN_PROGRESS_ACTOR_ENVIRONMENT]).toBe(
        '{"kind":"unknown"}',
      );
      await unknownSession.finish('passed');
    }

    // Opt-out `DEVKIT_RUN_PROGRESS=off` returns NOOP_SESSION before any actor resolution/I/O.
    const optedOut = await openRunProgress({
      kind: 'test',
      label: 'opted-out',
      steps: [{ name: 'only', wave: 1 }],
      environment: {
        [RUN_PROGRESS_ENVIRONMENT]: RUN_PROGRESS_DISABLED,
        DEVKIT_ACTOR: 'malformed-that-would-throw-if-resolved',
      },
    });
    expect(optedOut.id).toBeNull();
  });

  test('propagates actor through DEVKIT_RUN_PROGRESS_ACTOR without re-resolving and sweeps expired and orphaned .actors files', async () => {
    const { root, profileFile, progressRoot } = await createProgressNodeFixture();
    const inheritedActor: Actor = {
      kind: 'agent',
      harness: 'Codex',
      model: 'inherited-model',
      address: '01900000-0000-7000-8000-000000000011',
      title: 'Inherited Thread',
    };

    let clockMs = Date.parse('2026-12-15T10:00:00.000Z');
    const now = () => new Date(clockMs);

    const parent = await openRunProgress({
      kind: 'gate',
      label: 'parent-run',
      project: 'demo-project',
      steps: [{ name: 'wave-1', wave: 1 }],
      progressRoot,
      visibility: 'group',
      environment: {},
      actor: inheritedActor,
      now,
    });
    expect(parent.id).not.toBeNull();
    if (parent.id === null) return;

    // Child inherits DEVKIT_RUN_PROGRESS_ACTOR even when DEVKIT_ACTOR differs (O(1) propagation wins over re-resolving).
    const child = await openRunProgress({
      kind: 'test',
      label: 'child-run',
      project: 'demo-project',
      steps: [{ name: 'sub', wave: 1 }],
      environment: {
        ...parent.childEnvironment(),
        DEVKIT_ACTOR: 'harness=Other,model=should-not-win',
      },
      now,
    });
    expect(child.id).not.toBeNull();
    if (child.id === null) return;
    await child.finish('passed');
    await parent.finish('passed');

    const beforeSweep = await readNodeRunProgress({
      profileFile,
      now,
      retentionMs: 60_000,
    });
    expect(beforeSweep.status).toBe('ok');
    if (beforeSweep.status !== 'ok') return;
    expect(beforeSweep.runs.find((run) => run.id === child.id)?.actor).toEqual(
      inheritedActor,
    );

    // Create an orphaned `.actors/<uuid>.json` without a matching `<uuid>.json`.
    const orphanId = randomUUID();
    const orphanFile = path.join(progressRoot, '.actors', `${orphanId}.json`);
    await writeFile(
      orphanFile,
      `${JSON.stringify({ schema: RUN_PROGRESS_ACTOR_SCHEMA, id: orphanId, actor: inheritedActor })}\n`,
    );

    // Advance past retention and sweep: expired `<id>.json`, their `.actors/<id>.json`, AND the orphan are removed.
    const writtenAt = new Date(clockMs);
    await utimes(orphanFile, writtenAt, writtenAt);
    await sweepExpiredRunProgress(progressRoot, { now, retentionMs: 60_000 });
    /* A record missed in one look is not a run that is gone: its name stays until it is old. */
    expect(await Bun.file(orphanFile).exists()).toBe(true);
    clockMs += 120_000;
    await sweepExpiredRunProgress(progressRoot, { now, retentionMs: 60_000 });
    expect(
      await Bun.file(path.join(progressRoot, '.actors', `${parent.id}.json`)).exists(),
    ).toBe(false);
    expect(
      await Bun.file(path.join(progressRoot, '.actors', `${child.id}.json`)).exists(),
    ).toBe(false);
    expect(await Bun.file(orphanFile).exists()).toBe(false);

    // End-to-end observe-only step-plan (`withNamedRun` -> `executeStepsWithProgress` -> `openRunProgress`)
    // preserves actor into finished run-progress.
    const namedRunDir = path.join(root, 'named-runs');
    await mkdir(namedRunDir, { recursive: true });
    const stepOutcome = await runStepPlanInNodePlace({
      plan: {
        schema: 'run-step-plan/v1',
        steps: [{ name: 'echo-step', argv: ['true'] }],
      },
      label: 'step-plan-with-actor',
      kind: 'quality',
      projectId: 'demo-project',
      observeOnly: true,
      runtimeMaxSeconds: 60,
      namedRunDirectory: namedRunDir,
      progressRoot,
      report: () => {},
      deps: {
        ambientEnvironment: {
          DEVKIT_ACTOR:
            'harness=Codex,model=step-model,address=01900000-0000-7000-8000-000000000012,title=Step Plan Chat',
        },
        execute: async () => 0,
      },
    });
    expect(stepOutcome).toEqual({ status: 'ran', exitCode: 0 });
    const afterPlan = await readNodeRunProgress({ profileFile });
    expect(afterPlan.status).toBe('ok');
    if (afterPlan.status !== 'ok') return;
    const planRun = afterPlan.runs.find((run) => run.label === 'step-plan-with-actor');
    expect(planRun?.status).toBe('passed');
    expect(planRun?.actor).toEqual({
      kind: 'agent',
      harness: 'Codex',
      model: 'step-model',
      address: '01900000-0000-7000-8000-000000000012',
      title: 'Step Plan Chat',
    });
  });
});
