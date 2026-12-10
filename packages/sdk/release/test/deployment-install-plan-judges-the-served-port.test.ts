import { expect, test } from 'bun:test';
import path from 'node:path';
import { lstatOrNull } from 'stitchdevkit';
import { importDeploymentPlacement } from '../src/deployment/adoption.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import {
  deployment,
  fixtureForInstall,
  servedDomain,
} from './fixtures/deployment-install.ts';

/*
 * A two-phase install confirms a digest of what it planned, so what the plan does not judge
 * the operator confirms blind. A release served today on a port that another deployment of the
 * node holds can never be installed — the node issues no other port under a running product —
 * and the plan is where that is said: by the holder's name, with no digest to confirm and
 * nothing written. The same plan with the port free passes.
 */
test('a plan of a release served on a port another deployment holds is refused by the holder, before any digest is confirmed', async () => {
  const servedPort = 3987;
  const node = await fixtureForInstall({ servedPort });
  await node.releaseFixture('1.0.0');
  const { stateRoot } = node.profile;
  const before = await readDeploymentReservations(stateRoot);

  /* Free: the plan adopts the port it is served on, and planning it files nothing. */
  const free = await node.invoke('plan');
  if (free.result.status !== 'planned') throw new Error(free.stderr);
  expect(free.result.plan.actions.ports).toEqual({
    PORT: { port: servedPort, source: 'passport', domain: servedDomain },
  });
  expect(await readDeploymentReservations(stateRoot)).toEqual(before);
  const digest = free.result.plan.digest;

  /* Another deployment of the node takes the port. */
  const holder = await importDeploymentPlacement({
    stateRoot,
    placement: {
      identity: { ...deployment, projectId: 'other-project' },
      runtimeRoot: path.join(node.fixture.root, 'other-runtime'),
      port: { variable: 'PORT', port: servedPort },
    },
  });
  expect(holder.status).toBe('imported');
  const held = await readDeploymentReservations(stateRoot);

  const refusal = `deployment-port-adoption-refused: fixture/primary/production is served on ${servedPort} (passport site ${servedDomain}) for PORT, and port ${servedPort} is held by other-project/primary/production`;
  const refused = await node.invoke('plan');
  expect(refused.result).toEqual({
    schema: 'deployment-install-result/v1',
    status: 'refused',
    code: 'plan-unavailable',
    confirmedDigest: null,
    currentDigest: null,
  });
  expect(refused.stderr).toContain(refusal);

  /* The digest planned while the port was free confirms nothing now. */
  const confirmed = await node.invoke('apply', ['--confirm', digest]);
  expect(confirmed.result).toMatchObject({ status: 'refused', confirmedDigest: digest });
  expect(confirmed.stderr).toContain(refusal);
  expect(await lstatOrNull(path.join(node.runtimeRoot, 'current'))).toBeNull();
  expect(await readDeploymentReservations(stateRoot)).toEqual(held);
});
