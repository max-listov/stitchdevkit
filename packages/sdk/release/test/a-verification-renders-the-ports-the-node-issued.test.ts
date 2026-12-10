import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readIssuedNodePorts } from '../src/engine/node-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

test('a verification reads the ports this node issued the deployment, and only its own', async () => {
  const fixture = await createReleaseFixture();
  const nodeStateRoot = await tempRoot('issued-ports-');
  const project = boundReleaseProject({
    ...fixture.project,
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    environmentNames: { required: [], ports: ['FIXTURE_PORT'], database: [] },
    processes: fixture.project.processes.map((entry) => ({
      ...entry,
      portEnv: ['FIXTURE_PORT'],
    })),
  });
  expect(await readIssuedNodePorts(project, nodeStateRoot)).toBeUndefined();
  const reserve = async (projectId: string, variable: string) => {
    const outcome = await reserveFixtureDeploymentPort({
      stateRoot: nodeStateRoot,
      identity: {
        schemaVersion: 1,
        projectId,
        deploymentId: 'primary',
        environment: 'production',
      },
      variable,
      profile: 'production',
    });
    if (outcome.status !== 'reserved') throw new Error('the fixture holds no port');
    return String(outcome.reservation.port);
  };
  const own = await reserve(project.id, 'FIXTURE_PORT');
  await reserve('another-project', 'FIXTURE_PORT');
  await reserve(project.id, 'NOT_READ_PORT');
  expect(await readIssuedNodePorts(project, nodeStateRoot)).toEqual({
    FIXTURE_PORT: own,
  });
  /* Off the node there is nothing to read, and nothing is invented. */
  expect(await readIssuedNodePorts(project, undefined)).toBeUndefined();
});
