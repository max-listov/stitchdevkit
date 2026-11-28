import { expect, test } from 'bun:test';
import { resolveDeploymentPlan } from '../src/deployment/plan.ts';
import {
  createSuiteAdoptionFixture,
  type SuiteSupply,
} from './suite-adoption-fixture.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

/**
 * A DevKit update changes the receipt, the archive and the package files that name it. Whether the
 * product has to be released for it depends on one fact: did the update move what an application
 * runs of the package (`stitchdevkit/runtime`, `stitchdevkit/release-transition` and the packages they
 * import)? The receipt of each release states it; two equal statements are a tooling-only update.
 */
test('an update that leaves the runtime graph as it was is tooling only: nothing is released', async () => {
  const fixture = await createSuiteAdoptionFixture({
    active: 'current',
    target: 'current',
    runtimeGraph: { active: A, target: A },
    productChange: false,
  });
  const plan = await resolveDeploymentPlan({
    config: fixture.config,
    activeSha: fixture.activeSha,
    targetSha: fixture.targetSha,
  });
  expect(plan?.kind).toBe('no-op');
  expect(plan?.reason).toContain('devkit-tooling-only');
  expect(plan?.adoptionPaths).toEqual(
    expect.arrayContaining(['package.json', 'bun.lock', 'scripts/release/package.json']),
  );
});

test('the same update together with an edit of product code is an ordinary release', async () => {
  const fixture = await createSuiteAdoptionFixture({
    active: 'current',
    target: 'current',
    runtimeGraph: { active: A, target: A },
  });
  const plan = await resolveDeploymentPlan({
    config: fixture.config,
    activeSha: fixture.activeSha,
    targetSha: fixture.targetSha,
    requestedComponents: ['backend'],
  });
  expect(plan?.kind).toBe('selective');
  expect(plan?.components).toEqual(['backend']);
  expect(plan?.adoptionPaths).toContain('package.json');
});

test('an update that moves the runtime graph is a release, and no path of it is set aside', async () => {
  const fixture = await createSuiteAdoptionFixture({
    active: 'current',
    target: 'current',
    runtimeGraph: { active: A, target: B },
    productChange: false,
  });
  const plan = await resolveDeploymentPlan({
    config: fixture.config,
    activeSha: fixture.activeSha,
    targetSha: fixture.targetSha,
  });
  expect(plan?.kind).not.toBe('no-op');
  expect(plan?.adoptionPaths).toEqual([]);
});

test('a release that does not state its runtime graph is read as having moved it', async () => {
  for (const runtimeGraph of [
    { active: null, target: A },
    { active: A, target: null },
  ]) {
    const fixture = await createSuiteAdoptionFixture({
      active: 'current',
      target: 'current',
      runtimeGraph,
      productChange: false,
    });
    const plan = await resolveDeploymentPlan({
      config: fixture.config,
      activeSha: fixture.activeSha,
      targetSha: fixture.targetSha,
    });
    expect(plan?.kind).not.toBe('no-op');
    expect(plan?.adoptionPaths).toEqual([]);
  }
});

/**
 * The three packages of the earlier supply become the one current package, which also changes its
 * name. The active commit holds a receipt that cannot state a runtime graph, so the move is a release.
 */
test('three historical packages becoming the single package predate the statement and set nothing aside', async () => {
  const fixture = await createSuiteAdoptionFixture({
    active: 'historical',
    target: 'single',
  });
  const plan = await resolveDeploymentPlan({
    config: fixture.config,
    activeSha: fixture.activeSha,
    targetSha: fixture.targetSha,
  });
  expect(plan?.kind).toBe('full');
  expect(plan?.adoptionPaths).toEqual([]);
});

/*
 * A commit of an earlier layout says nothing the engine can compare: whichever side holds one, the
 * change is a product release and no path of it is set aside.
 */
test('a commit of an earlier layout on either side sets nothing aside', async () => {
  const pairs: Array<{ active: SuiteSupply; target: SuiteSupply }> = [
    { active: 'single', target: 'historical' },
    { active: 'historical', target: 'current' },
  ];
  for (const sides of pairs) {
    const fixture = await createSuiteAdoptionFixture(sides);
    const plan = await resolveDeploymentPlan({
      config: fixture.config,
      activeSha: fixture.activeSha,
      targetSha: fixture.targetSha,
    });
    expect(plan?.adoptionPaths).toEqual([]);
  }
});
