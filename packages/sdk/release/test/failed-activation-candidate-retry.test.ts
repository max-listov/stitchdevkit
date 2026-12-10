import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import type { z } from 'zod';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import {
  ComponentGraphSchema,
  planComponentRelease,
  type ReleaseGateDefinitionSchema,
} from '../src/plan/component-plan.ts';
import { ProcessActivationFailure } from '../src/process/process-activation.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

type ReleaseGateDefinition = z.infer<typeof ReleaseGateDefinitionSchema>;

const graph = ComponentGraphSchema.parse({
  schemaVersion: 2,
  ignoredPaths: [],
  universalGates: ['fixture-gate'],
  universalProbes: ['fixture-probe'],
  databaseInputs: [],
  components: [
    {
      id: 'backend',
      inputs: ['packages/backend/**'],
      dependencies: [],
      gates: [],
      builds: ['fixture-build'],
      outputs: ['build-output'],
      processes: ['fixture-api'],
      probes: [],
    },
    {
      id: 'frontend',
      inputs: ['packages/frontend/**'],
      dependencies: [],
      gates: [],
      builds: ['frontend-build'],
      outputs: ['frontend-output'],
      processes: [],
      probes: [],
    },
  ],
});

const gateDefinitions: Record<string, ReleaseGateDefinition> = {
  'fixture-gate': { phase: 'validate', dependsOn: [] },
};

function releasePlan(forceFull: boolean) {
  return planComponentRelease({
    graph,
    gateDefinitions,
    buildDefinitions: {
      'fixture-build': { dependsOn: [] },
      'frontend-build': { dependsOn: [] },
    },
    changedPaths: ['packages/backend/src/index.ts'],
    forceFull,
  });
}

async function commit(publisherRoot: string, file: string, content: string) {
  await Bun.write(path.join(publisherRoot, file), content);
  for (const args of [
    ['add', file],
    ['commit', '-m', `${path.basename(file)} release`],
    ['push', 'origin', 'main'],
  ]) {
    await runStageCommand({
      command: 'git',
      args,
      cwd: publisherRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  }
  return git(publisherRoot, 'rev-parse', 'HEAD');
}

async function failedActivationFixture() {
  const fixture = await createReleaseFixture({ retainedReleases: 2 });
  await commit(
    fixture.publisherRoot,
    'scripts/frontend-build.ts',
    "await Bun.write('frontend-output', 'built');\n",
  );
  const gitignore = await Bun.file(path.join(fixture.publisherRoot, '.gitignore')).text();
  const initialSha = await commit(
    fixture.publisherRoot,
    '.gitignore',
    `${gitignore}frontend-output\n`,
  );
  let failSha: string | null = null;
  const supervisor = fixture.project.processSupervisor;
  const componentCommands = fixture.project.componentCommands;
  if (!componentCommands) throw new Error('Fixture component commands are missing');
  const project = boundReleaseProject({
    ...fixture.project,
    retainedReleases: 2,
    probes: [{ id: 'fixture-probe', phase: 'post-activation', async verify() {} }],
    componentCommands: {
      gates: componentCommands.gates,
      builds: {
        ...componentCommands.builds,
        'frontend-build': {
          executable: 'bun',
          args: ['scripts/frontend-build.ts'],
        },
      },
    },
    processSupervisor: {
      ...supervisor,
      async activate(context, input) {
        const result = await supervisor.activate(context, input);
        const targetSha = input.bindings['fixture-api']?.sha;
        if (targetSha === failSha) {
          failSha = null;
          throw new ProcessActivationFailure('fixture activation failed', {
            ...result,
            servingGeneration: 'target',
          });
        }
        return result;
      },
    },
  });
  const initial = ReleaseOptionsSchema.parse({
    ...fixture.options,
    sha: initialSha,
    project,
    processMode: 'supervisor',
    plan: releasePlan(true),
  });
  await runRelease(initial);
  const failedSha = await commit(
    fixture.publisherRoot,
    'packages/backend/src/index.ts',
    'export const revision = 2;\n',
  );
  failSha = failedSha;
  const selective = ReleaseOptionsSchema.parse({
    ...initial,
    command: 'auto',
    sha: failedSha,
    plan: releasePlan(false),
  });
  await expect(runRelease(selective)).rejects.toThrow('fixture activation failed');
  expect(await getActiveReleaseSha(createReleaseLayout(initial))).toBe(initialSha);
  const failedMetadata = await readReleaseMetadata(createReleaseLayout(selective));
  expect(failedMetadata.processActivation).not.toBeNull();
  return { failedSha, initial, selective, publisherRoot: fixture.publisherRoot };
}

describe('a failed activation does not poison its candidate', () => {
  test('the same deployment plan retries the exact SHA without host cleanup', async () => {
    const { failedSha, selective } = await failedActivationFixture();
    await runRelease(selective);
    expect(await getActiveReleaseSha(createReleaseLayout(selective))).toBe(failedSha);
  }, 120_000);

  test('a changed plan preserves the sealed candidate and needs a new exact SHA', async () => {
    const { initial, selective, publisherRoot } = await failedActivationFixture();
    const layout = createReleaseLayout(selective);
    const metadataBefore = await Bun.file(layout.metadataPath).text();
    const outputBefore = await Bun.file(
      path.join(layout.releaseRoot, 'build-output'),
    ).text();
    const fullRetry = ReleaseOptionsSchema.parse({
      ...selective,
      plan: releasePlan(true),
    });
    await expect(runRelease(fullRetry)).rejects.toThrow('candidate-composition-mismatch');
    expect(await getActiveReleaseSha(createReleaseLayout(initial))).toBe(initial.sha);
    expect(await Bun.file(layout.metadataPath).text()).toBe(metadataBefore);
    expect(await Bun.file(path.join(layout.releaseRoot, 'build-output')).text()).toBe(
      outputBefore,
    );
    const sha = await commit(
      publisherRoot,
      'packages/backend/src/index.ts',
      'export const revision = 3;\n',
    );
    const nextRelease = ReleaseOptionsSchema.parse({ ...fullRetry, sha });
    await runRelease(nextRelease);
    expect(await getActiveReleaseSha(createReleaseLayout(initial))).toBe(sha);
    expect(
      (await readReleaseMetadata(createReleaseLayout(nextRelease))).builtOutputs,
    ).toEqual(['build-output', 'frontend-output']);
  }, 120_000);
});
