import { expect, spyOn, test } from 'bun:test';
import { readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import { readPm2StopPolicyRetirement } from '../../src/adapters/pm2-stop-policy-retirement-store.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import { verifyRelease } from '../../src/engine/stages/verify.ts';
import {
  ProcessActivationEvidenceSchema,
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../../src/process/process-activation.ts';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../../src/process/process-binding.ts';
import {
  pm2StopPolicyRetirementFixture,
  RETIREMENT_PROCESS,
  retirementActivation,
  retirementMetadata,
} from './pm2-stop-policy-retirement-state.ts';

const manager = Bun.env.PM2_HOME;
if (
  !manager ||
  !path.isAbsolute(manager) ||
  !path.basename(manager).startsWith('pm2-stop-policy-retirement-')
)
  throw new Error('This fixture requires its own pm2-stop-policy-retirement-* PM2_HOME');

test('isolated PM2 retires the exact Old grant only after VERIFY and lets unchanged adoption reach Next', async () => {
  const supervisor = createPm2Supervisor();
  await runStageCommand({
    command: 'pm2',
    args: ['ping'],
    cwd: process.cwd(),
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'require-zero' },
  });
  const f = await pm2StopPolicyRetirementFixture(supervisor);
  await rm(f.fixedContext.currentLink);
  const activate = (
    context: ReleaseProcessContext,
    binding: ReleaseProcessBinding,
    before: Record<string, ReleaseProcessSnapshot>,
  ) =>
    supervisor.activate(context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: [RETIREMENT_PROCESS],
      targetBindingStrategy: 'disruptive',
      bindings: { [RETIREMENT_PROCESS]: binding },
      actions: { [RETIREMENT_PROCESS]: 'reconcile' },
      before,
      async switchCurrent() {
        await rm(context.currentLink, { force: true });
        await symlink(context.releaseRoot, context.currentLink);
      },
    });
  const ready = async (context: ReleaseProcessContext) => {
    await until(
      async () => {
        try {
          return (
            (await readFile(
              path.join(context.stateRoot, `ready-${context.sha}`),
              'utf8',
            )) === context.sha
          );
        } catch (cause) {
          if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')
            return false;
          throw cause;
        }
      },
      10000,
      'Native worker did not become ready',
    );
  };
  const evidenceFor = (input: {
    context: ReleaseProcessContext;
    binding: ReleaseProcessBinding;
    result: ProcessActivationResult;
    before?: ReleaseProcessSnapshot;
    predecessorBinding?: ReleaseProcessBinding;
  }) => {
    const after = input.result.after[RETIREMENT_PROCESS];
    if (!after) throw new Error('Native successor snapshot missing');
    const base = retirementActivation({
      sha: input.context.sha,
      binding: input.binding,
      snapshot: after,
      before: input.before,
      predecessorBinding: input.predecessorBinding,
    });
    return ProcessActivationEvidenceSchema.parse({
      ...base,
      operations: input.result.operations,
      progress: { ...input.result.progress, activationCompleted: true },
      observation: input.result.observation,
    });
  };
  const initial = await activate(f.oldContext, f.old.binding, {});
  await ready(f.oldContext);
  const oldBefore = initial.after[RETIREMENT_PROCESS];
  if (!oldBefore) throw new Error('Native predecessor missing');
  await retirementMetadata(
    f.oldContext,
    evidenceFor({ context: f.oldContext, binding: f.old.binding, result: initial }),
  );
  const oldMetadata = await readFile(
    path.join(f.oldContext.releaseRoot, '.release.json'),
    'utf8',
  );
  const fixed = await activate(f.fixedContext, f.fixed.binding, initial.after);
  await ready(f.fixedContext);
  const fixedEvidence = evidenceFor({
    context: f.fixedContext,
    binding: f.fixed.binding,
    result: fixed,
    before: oldBefore,
    predecessorBinding: f.old.binding,
  });
  await retirementMetadata(f.fixedContext, fixedEvidence);
  const oldStop = fixedEvidence.operations.flatMap(
    (operation) => operation.stops ?? [],
  )[0];
  expect(oldStop).toMatchObject({
    status: 'clean',
    exitCode: 130,
    journalExitCode: 130,
    observedStopped: true,
    removed: true,
    policy: { source: 'predecessor-adoption' },
  });
  const declaration = canonicalJson(f.fixedContext.project.processActivation);
  const quiet = spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    const refusedProject = defineReleaseProject({
      ...f.options.project,
      probes: [
        {
          id: 'public',
          phase: 'public',
          verify: async () => {
            throw new Error('native-public-control');
          },
        },
      ],
    });
    await expect(
      verifyRelease({ ...f.options, project: refusedProject }, {}),
    ).rejects.toThrow('native-public-control');
    expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).toBeNull();
    const project = defineReleaseProject({
      ...f.options.project,
      probes: [
        {
          id: 'public',
          phase: 'public',
          verify: async () => {
            await ready(f.fixedContext);
            return undefined;
          },
        },
      ],
    });
    const verified = await verifyRelease({ ...f.options, project }, {});
    expect(await readPm2StopPolicyRetirement(f.fixedContext, f.adoption)).not.toBeNull();
    /* The real adapter over a real generation: a process the release started carries nothing undeclared. */
    expect(verified.undeclaredEnvironment).toEqual({});
  } finally {
    quiet.mockRestore();
  }
  const fixedBefore = fixed.after[RETIREMENT_PROCESS];
  if (!fixedBefore) throw new Error('Fixed native snapshot missing');
  const next = await activate(f.nextContext, f.next.binding, fixed.after);
  await ready(f.nextContext);
  const nextEvidence = evidenceFor({
    context: f.nextContext,
    binding: f.next.binding,
    result: next,
    before: fixedBefore,
    predecessorBinding: f.fixed.binding,
  });
  await retirementMetadata(f.nextContext, nextEvidence);
  expect(
    nextEvidence.operations.flatMap((operation) => operation.stops ?? [])[0],
  ).toMatchObject({ status: 'clean', exitCode: 130, policy: { source: 'generation' } });
  expect(canonicalJson(f.nextContext.project.processActivation)).toBe(declaration);
  expect(
    await readFile(path.join(f.oldContext.releaseRoot, '.release.json'), 'utf8'),
  ).toBe(oldMetadata);

  const resurrected = await activate(
    { ...f.oldContext, project: f.fixedContext.project },
    f.old.binding,
    next.after,
  );
  await ready(f.oldContext);
  let refusal: ProcessActivationFailure | undefined;
  try {
    await activate(f.fixedContext, f.fixed.binding, resurrected.after);
  } catch (cause) {
    if (!(cause instanceof ProcessActivationFailure)) throw cause;
    refusal = cause;
  }
  if (!refusal) throw new Error('Retired old predecessor was admitted again');
  expect(refusal.cause).toBeInstanceOf(Error);
  if (!(refusal.cause instanceof Error)) throw refusal;
  expect(refusal.cause.message).toContain('pm2-stop-policy-adoption-retired-predecessor');
  expect(refusal.result.progress?.predecessorStop).toBe('not-attempted');
  expect(refusal.result.progress?.candidateStart).toBe('not-attempted');
  expect((await supervisor.inspect(f.fixedContext))[RETIREMENT_PROCESS]?.pid).toBe(
    resurrected.after[RETIREMENT_PROCESS]?.pid,
  );
  console.log(
    JSON.stringify({
      nativePm2Retirement: true,
      failedPublicDidNotRetire: true,
      unchangedAdoptionReachesNext: true,
      oldResurrectionRefused: true,
      immutableOldMetadata: true,
      undeclaredEnvironmentClean: true,
      oldExit: oldStop?.exitCode,
    }),
  );
}, 70000);
