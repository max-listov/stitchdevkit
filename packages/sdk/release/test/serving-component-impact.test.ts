import { expect, test } from 'bun:test';
import path from 'node:path';
import { releaseRuntimeRoot } from '../src/contract/project-schema.ts';
import { resolveDeploymentPlan } from '../src/deployment/plan.ts';
import { ServingCompositionSchema } from '../src/plan/serving-composition.ts';
import {
  addUnknownRuntimePath,
  createSuiteAdoptionFixture,
} from './suite-adoption-fixture.ts';

test('unknown inputs from an older process baseline cannot disappear behind the logical current SHA', async () => {
  const fixture = await createSuiteAdoptionFixture();
  const targetSha = await addUnknownRuntimePath(fixture.publisherRoot);
  const runtimeRoot = releaseRuntimeRoot(fixture.config.project);
  const serving = (sha: string) =>
    ServingCompositionSchema.parse({
      releaseSha: targetSha,
      processes: {
        'fixture-api': {
          sha,
          releaseRoot: path.join(runtimeRoot, 'releases', sha),
          outputs: { 'dist/backend': 'a'.repeat(64) },
          generationDigest: null,
        },
      },
    });
  const input = {
    config: fixture.config,
    activeSha: targetSha,
    targetSha,
    servingComposition: serving(fixture.activeSha),
  };
  const plan = await resolveDeploymentPlan(input);
  expect(plan?.changedPaths).toContain('unclassified-runtime.ts');
  expect(plan?.selection?.published).toEqual(['backend', 'frontend']);
  await expect(
    resolveDeploymentPlan({ ...input, requestedComponents: ['frontend'] }),
  ).rejects.toThrow('unclassified-runtime-input');
  const equal = await resolveDeploymentPlan({
    ...input,
    servingComposition: serving(targetSha),
  });
  expect(equal?.kind).toBe('no-op');
  expect(equal?.selection?.published).toEqual([]);
});

/*
 * A supervisor move renames the process (a `site` under the former supervisor becomes the systemd `site-frontend`), and a
 * new role adds one: the serving release runs no such process, so there is no revision to compare
 * with. The plan once refused with `serving-binding-missing` and pointed at nothing; the component
 * is measured from nothing instead, and published.
 */
test('a process the serving release does not run yet is published from all of its inputs', async () => {
  const fixture = await createSuiteAdoptionFixture();
  const plan = await resolveDeploymentPlan({
    config: fixture.config,
    activeSha: fixture.targetSha,
    targetSha: fixture.targetSha,
    servingComposition: ServingCompositionSchema.parse({
      releaseSha: fixture.targetSha,
      processes: {},
    }),
  });
  expect(plan?.kind).not.toBe('no-op');
  expect(plan?.selection?.published).toContain('backend');
  expect(plan?.processes).toContain('fixture-api');
});
