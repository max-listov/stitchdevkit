import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  describeNodePortMap,
  NodePortMapSchema,
  readNodePortMap,
} from '../src/node/port-map.ts';
import {
  NODE_PORT_MAP_V1_REMOVAL_DATE,
  NODE_PORT_MAP_V2,
  NodePortMapV1Schema,
} from '../src/node/port-map-v1.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { reserveFixtureDeploymentPort } from './fixtures/deployment-reservation.ts';

/*
 * A role behind the switch holds two ports, and the node's port map shows both: the standby port is
 * where a release's candidate listens, and a reader who sees it taken without a name for it is
 * left guessing. `node-port-map/v2` names it; a reader that does not ask for `v2` is answered
 * `v1` for one release, because `v1` readers parse strictly.
 */

const roots = temporaryRoots();
const identity = (deploymentId: string): ReleaseObservationIdentity => ({
  schemaVersion: 1,
  projectId: 'shop',
  deploymentId,
  environment: 'production',
});
const range = { from: 41_200, to: 41_205 };

async function node() {
  const stateRoot = await roots('port-map-standby-');
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: identity('primary'),
    variable: 'PORT',
    standby: true,
  });
  await reserveFixtureDeploymentPort({
    stateRoot,
    range,
    identity: identity('preview'),
    variable: 'PORT',
  });
  return stateRoot;
}

test('each deployment port carries the standby port beside it, or null', async () => {
  const map = await readNodePortMap({ stateRoot: await node() });
  expect(map.schema).toBe('node-port-map/v2');
  expect(
    map.deployments.map(({ port, standbyPort, identity }) => [
      identity.deploymentId,
      port,
      standbyPort,
    ]),
  ).toEqual([
    ['primary', 41_200, 41_201],
    ['preview', 41_202, null],
  ]);
  expect(map.free).toEqual([41_203, 41_204, 41_205]);
  const printed = describeNodePortMap(map);
  expect(printed).toContain('41200');
  expect(printed).toContain('standby 41201');
  expect(printed.split('\n').find((line) => line.includes('41202'))).not.toContain(
    'standby',
  );
});

test('the node read answers v2 to a reader that asks for it and v1 to any other, both strict and both tolerated', async () => {
  const map = await readNodePortMap({ stateRoot: await node() });
  const processor = createResidentNodeReadProcessor({
    handlers: {
      snapshot: async () => null,
      failures: async () => null,
      targets: async () => null,
      observations: async () => null,
      plane: async () => null,
      ports: async () => map,
      routes: async () => null,
      databases: async () => null,
      publications: async () => null,
      receipt: async () => null,
      log: async () => null,
    },
  });
  const ask = (extra: Record<string, unknown>) =>
    processor(null, {
      schema: 'resident-node-read-request/v1',
      requestId: crypto.randomUUID(),
      operation: 'node-ports-read',
      ...extra,
    });
  const v2 = ResidentNodeReadResponseSchema.parse(
    await ask({ portMapSchema: NODE_PORT_MAP_V2 }),
  );
  expect(v2).toMatchObject({ status: 'ok', result: map });
  expect(NodePortMapSchema.parse(v2.status === 'ok' ? v2.result : null)).toEqual(map);

  const v1 = ResidentNodeReadResponseSchema.parse(await ask({}));
  const v1Map = NodePortMapV1Schema.parse(v1.status === 'ok' ? v1.result : null);
  expect(v1Map.schema).toBe('node-port-map/v1');
  for (const entry of v1Map.deployments) expect(entry).not.toHaveProperty('standbyPort');
  /* To a v1 reader the standby port is the row the registry holds for it, as it would list it itself. */
  expect(
    v1Map.deployments.map(({ port, variable, identity }) => [
      identity.deploymentId,
      variable,
      port,
    ]),
  ).toEqual([
    ['primary', 'PORT', 41_200],
    ['primary', 'devkit-standby:PORT', 41_201],
    ['preview', 'PORT', 41_202],
  ]);
  /* The standby port is still not offered as free to a v1 reader. */
  expect(v1Map.free).toEqual([41_203, 41_204, 41_205]);

  for (const answer of [await ask({}), await ask({ portMapSchema: NODE_PORT_MAP_V2 })])
    expect(readCompatibleResidentNodeResponse(answer).status).toBe('supported');
  /* A version this node does not write is refused as a request, not answered in another. */
  expect(await ask({ portMapSchema: 'node-port-map/v9' })).toMatchObject({
    status: 'refused',
    reason: 'invalid-request',
  });
});

test('the v1 window has a date it closes on', () => {
  expect(Date.parse(NODE_PORT_MAP_V1_REMOVAL_DATE)).toBeGreaterThan(
    Date.parse('2026-12-08'),
  );
});
