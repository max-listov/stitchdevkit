import { expect, test } from 'bun:test';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { verifyRelease } from '../src/engine/stages/verify.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

/*
 * A zero-downtime release whose routes do not yet go through the switch activates once as a restart
 * (`settleSwitchBootstrap`): the plan it activates names `disruptive`, while the fresh verification
 * that follows is handed the declared plan, which names `zero-downtime`. It refused that release as
 * "Verification plan differs from the activated process plan" after the release had activated and
 * served. The plan the activation ran is the one verified; any other difference is still refused.
 */
test('a release that restarted once is verified as the plan it activated, and only that difference is forgiven', async () => {
  const fixture = await createReleaseFixture();
  const activated = ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: {
      ...fixture.options.project,
      processActivation: { targetBindingStrategy: 'disruptive' },
    },
    plan: ComponentReleasePlanSchema.parse({
      ...fixtureReleasePlan,
      targetBindingStrategy: 'disruptive',
    }),
  });
  await runRelease(activated);
  const recorded = (await readReleaseMetadata(createReleaseLayout(activated)))
    .activationPlan;
  expect(recorded?.targetBindingStrategy).toBe('disruptive');

  const declared = (plan: Record<string, unknown>) =>
    ReleaseOptionsSchema.parse({
      ...activated,
      command: 'verify',
      project: {
        ...activated.project,
        processActivation: {
          ...activated.project.processActivation,
          targetBindingStrategy: 'zero-downtime',
        },
      },
      plan: ComponentReleasePlanSchema.parse({
        ...fixtureReleasePlan,
        ...plan,
        targetBindingStrategy: 'zero-downtime',
      }),
    });
  const verified = await verifyRelease(declared({}), {});
  expect(verified.sha).toBe(activated.sha);

  /* The negative control: a plan that differs in more than the strategy is still not the one that ran. */
  await expect(
    verifyRelease(declared({ databaseImpact: !fixtureReleasePlan.databaseImpact }), {}),
  ).rejects.toThrow('Verification plan differs from the activated process plan');
}, 60_000);
