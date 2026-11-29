import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { createReleaseLayout } from '../src/engine/layout.ts';
import {
  activationIsSettled,
  readReleaseMetadata,
  writeReleaseMetadata,
} from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { validateRollbackTarget } from '../src/engine/rollback-target.ts';
import { recoverUnsettledActivation } from '../src/engine/settle-unsettled.ts';
import type { ProcessActivationIntent } from '../src/process/process-activation.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function markServingUnsettled(
  options: ReturnType<typeof ReleaseOptionsSchema.parse>,
) {
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  if (!metadata.processActivation) {
    throw new Error('Expected activated release fixture with processActivation');
  }
  const intent: ProcessActivationIntent = {
    schemaVersion: 1,
    planDigest: metadata.processActivation.planDigest,
    targetBindingStrategy: metadata.processActivation.targetBindingStrategy,
    selectedProcesses: metadata.processActivation.selectedProcesses,
    actions: metadata.processActivation.actions,
    decisions: metadata.processActivation.decisions,
    intendedBindings: metadata.processActivation.bindings,
    before: metadata.processActivation.before,
    previousBindings: metadata.processActivation.predecessorBindings ?? {},
    createdAt: new Date().toISOString(),
  };
  await writeReleaseMetadata(layout, {
    ...metadata,
    activatedAt: null,
    processActivationIntent: intent,
  });
  return layout;
}

describe('recover-unsettled-activation', () => {
  test('refuses unhealthy live processes without clearing intent, then settles when healthy and restores rollback guard', async () => {
    const fixture = await createReleaseFixture({ retainedReleases: 2 });
    const initial = ReleaseOptionsSchema.parse({
      ...fixture.options,
      processMode: 'supervisor',
    });
    await runRelease(initial);

    const layout = await markServingUnsettled(initial);
    expect(activationIsSettled(await readReleaseMetadata(layout))).toBe(false);

    /* While unsettled, rollback targeting the active SHA is allowed so the operator can re-activate. */
    await expect(
      validateRollbackTarget(
        ReleaseOptionsSchema.parse({
          ...initial,
          command: 'rollback',
          expectedCurrent: initial.sha,
        }),
      ),
    ).resolves.toBeUndefined();

    /* Negative control: a stopped process is refused and leaves processActivationIntent intact. */
    const originalInspect = initial.project.processSupervisor.inspect.bind(
      initial.project.processSupervisor,
    );
    const stoppedStatus: ReleaseProcessSnapshot['status'] = 'stopped';
    const deadSupervisor = {
      ...initial.project.processSupervisor,
      inspect: async (context: Parameters<typeof originalInspect>[0]) => {
        const live = await originalInspect(context);
        return Object.fromEntries(
          Object.entries(live).map(([name, snap]) => [
            name,
            { ...snap, status: stoppedStatus },
          ]),
        );
      },
    };
    const unhealthyResult = await recoverUnsettledActivation(
      ReleaseOptionsSchema.parse({
        ...initial,
        command: 'verify',
        project: { ...initial.project, processSupervisor: deadSupervisor },
      }),
    );
    expect(unhealthyResult.status).toBe('refused-unhealthy');
    if (unhealthyResult.status !== 'refused-unhealthy') {
      throw new Error('Expected refused-unhealthy');
    }
    expect(unhealthyResult.reasons.some((reason) => reason.includes('stopped'))).toBe(
      true,
    );
    const stillUnsettled = await readReleaseMetadata(layout);
    expect(stillUnsettled.activatedAt).toBeNull();
    expect(stillUnsettled.processActivationIntent).not.toBeNull();

    /* Positive control: when live supervisor reports healthy matching processes, recovery settles and audits. */
    const settledResult = await recoverUnsettledActivation(
      ReleaseOptionsSchema.parse({
        ...initial,
        command: 'verify',
      }),
    );
    expect(settledResult.status).toBe('settled');
    if (settledResult.status !== 'settled') {
      throw new Error('Expected settled');
    }
    expect(settledResult.observedProcesses).toEqual(['fixture-api']);
    const settledMetadata = await readReleaseMetadata(layout);
    expect(activationIsSettled(settledMetadata)).toBe(true);
    expect(settledMetadata.processActivationIntent).toBeNull();
    expect(settledMetadata.activatedAt).not.toBeNull();

    const auditLines = (await readFile(settledResult.auditFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(auditLines.map((row) => row.status)).toEqual(['refused-unhealthy', 'settled']);

    /* Idempotent repeat reports already-settled. */
    expect(
      await recoverUnsettledActivation(
        ReleaseOptionsSchema.parse({ ...initial, command: 'verify' }),
      ),
    ).toEqual({
      status: 'already-settled',
      sha: initial.sha,
    });

    /* Once settled, rollback to the already-active SHA returns to its conservative refusal. */
    await expect(
      validateRollbackTarget(
        ReleaseOptionsSchema.parse({
          ...initial,
          command: 'rollback',
          expectedCurrent: initial.sha,
        }),
      ),
    ).rejects.toThrow(`Rollback target is already active: ${initial.sha}`);
  }, 120_000);
});
