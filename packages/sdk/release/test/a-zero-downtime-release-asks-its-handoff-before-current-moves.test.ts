import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import {
  nodeBindingStandbyPorts,
  resolveNodeBinding,
} from '../src/engine/node-binding.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { activateRelease } from '../src/engine/stages/activate.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { runRelease } from './fixtures/release-without-pm2.ts';
import { createReleaseFixture, fixtureReleasePlan } from './project-fixture.ts';

const tempRoot = temporaryRoots();

async function commitNext(publisherRoot: string): Promise<string> {
  await writeFile(path.join(publisherRoot, 'next.txt'), 'next');
  for (const args of [
    ['add', 'next.txt'],
    ['commit', '-m', 'next'],
    ['push', 'origin', 'main'],
  ])
    await runStageCommand({
      command: 'git',
      args,
      cwd: publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
  return await git(publisherRoot, 'rev-parse', 'HEAD');
}

function handoffSupervisor(
  calls: string[],
  preflight: ReleaseProcessSupervisor['preflightTargetBindingHandoff'],
): ReleaseProcessSupervisor {
  return {
    id: 'switch-handoff',
    capabilities: { targetBindingHandoff: true },
    ...(preflight ? { preflightTargetBindingHandoff: preflight } : {}),
    async inspect() {
      return {};
    },
    async plan() {
      return { 'fixture-api': { action: 'reconcile', reason: 'target-binding-change' } };
    },
    async activate() {
      calls.push('activate');
      throw new Error('must not run');
    },
    async assertHealthy() {},
  };
}

describe('a zero-downtime release asks its handoff before current moves', () => {
  /* Whatever the strategy, a refusal ahead leaves current where it was and starts nothing. */
  const strategies: readonly ('zero-downtime' | 'disruptive')[] = [
    'zero-downtime',
    'disruptive',
  ];
  for (const strategy of strategies)
    test(`a ${strategy} release refused ahead leaves current and every process as they were`, async () => {
      const fixture = await createReleaseFixture();
      await runRelease(
        ReleaseOptionsSchema.parse({ ...fixture.options, processMode: 'filesystem' }),
      );
      const nextSha = await commitNext(fixture.publisherRoot);
      const calls: string[] = [];
      const project = boundReleaseProject({
        ...fixture.project,
        processActivation: { targetBindingStrategy: strategy },
        processSupervisor: handoffSupervisor(calls, async (_context, input) => {
          calls.push(
            `preflight:${input.targetBindingStrategy}:${Object.keys(input.actions).join(',')}`,
          );
          throw new Error(
            'traffic-switch-not-installed: the declared switch does not answer',
          );
        }),
      });
      const next = ReleaseOptionsSchema.parse({
        ...fixture.options,
        sha: nextSha,
        project,
        plan: ComponentReleasePlanSchema.parse({
          ...fixtureReleasePlan,
          targetBindingStrategy: strategy,
        }),
        processMode: 'supervisor',
      });
      await syncSource(next);
      await prepareRelease(next);
      await expect(activateRelease(next, {})).rejects.toThrow(
        'traffic-switch-not-installed',
      );
      expect(calls).toEqual([`preflight:${strategy}:fixture-api`]);
      expect(await getActiveReleaseSha(createReleaseLayout(next))).toBe(fixture.sha);
    });

  test('a supervisor whose node runs it behind a switch is placed with a standby port beside each port', async () => {
    const node = await tempRoot('devkit-standby-binding-');
    const fixture = await createReleaseFixture();
    const bind = (standbyPorts: boolean) =>
      resolveNodeBinding({
        placements: [],
        project: {
          ...fixture.options.project,
          runtimeRoot: undefined,
          deployment: { deploymentId: 'primary', environment: 'production' },
          environmentNames: { required: [], ports: ['PORT'], database: [] },
          processSupervisor: {
            ...handoffSupervisor([], undefined),
            placesStandbyPorts: async () => standbyPorts,
          },
        },
        sha: fixture.sha,
        nodeStateRoot: node,
        nodeRuntimeBase: path.join(node, 'deployments'),
      });
    const without = await bind(false);
    expect(without.standby).toEqual([]);
    const through = await bind(true);
    expect(through.reservations[0]?.port).toBe(without.reservations[0]?.port);
    expect(through.standby.map((entry) => entry.variable)).toEqual([
      'devkit-standby:PORT',
    ]);
    expect(nodeBindingStandbyPorts(through)).toEqual({
      PORT: String(through.standby[0]?.port),
    });
    expect(through.standby[0]?.port).not.toBe(through.reservations[0]?.port);
    /* The release through the switch keeps the standby port it was given: it is declared by it. */
    expect(
      (await readDeploymentReservations(node)).reservations.map(
        (entry) => entry.variable,
      ),
    ).toEqual(['PORT', 'devkit-standby:PORT']);
    /* Released without the switch again, the deployment stops holding its standby port. */
    await bind(false);
    const registry = await readDeploymentReservations(node);
    expect(registry.reservations.map((entry) => entry.variable)).toEqual(['PORT']);
    expect(registry.quarantined.map((entry) => entry.port)).toEqual([
      through.standby[0]?.port ?? 0,
    ]);
  });
});
