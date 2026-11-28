import { expect, test } from 'bun:test';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { runtimeOwnerAccessFor } from '../src/node/resident/node-read-access.ts';
import { runtimeOwnerDeclaration } from '../src/runtime/owner/owner-declaration.ts';

/*
 * A caller is granted what one entry of the profile says: those scopes over those targets. A
 * caller that holds dev stands and controls one runtime is declared in two entries, and the right
 * to hold a stand does not reach the runtime, nor the right to restart reach the stand.
 */

const callers = [
  { caller: 'observer', scopes: ['dev-stand-pin'], targets: ['stand-a', 'shared-id'] },
  { caller: 'observer', scopes: ['runtime-control'], targets: ['runtime-b'] },
  { caller: 'reader', scopes: ['runtime-read'], targets: ['runtime-b'] },
];

const access = runtimeOwnerAccessFor(
  HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'systemd',
    nodeId: 'node-alpha',
    environment: 'development',
    stateRoot: '/var/lib/example',
    runtimeOwnerService: { nodeConfigFile: '/etc/wire.json', callers },
  }),
);

test('each entry grants its scopes over its own targets', async () => {
  await access({ caller: 'observer', scope: 'dev-stand-pin', target: 'stand-a' });
  await access({ caller: 'observer', scope: 'runtime-control', target: 'runtime-b' });
  await access({ caller: 'reader', scope: 'runtime-read', target: null });
  expect(
    await access.grantedTargets?.({ caller: 'observer', scope: 'dev-stand-pin' }),
  ).toEqual(['shared-id', 'stand-a']);
  expect(
    await access.grantedTargets?.({ caller: 'reader', scope: 'dev-stand-pin' }),
  ).toEqual([]);
  expect(
    await access.grantedTargets?.({ caller: 'stranger', scope: 'dev-stand-pin' }),
  ).toEqual([]);
});

test('a scope of one entry does not reach the targets of another', async () => {
  for (const request of [
    { caller: 'observer', scope: 'runtime-control', target: 'stand-a' },
    { caller: 'observer', scope: 'runtime-control', target: 'shared-id' },
    { caller: 'observer', scope: 'dev-stand-pin', target: 'runtime-b' },
    { caller: 'observer', scope: 'runtime-force', target: 'runtime-b' },
    { caller: 'reader', scope: 'runtime-control', target: 'runtime-b' },
    { caller: 'stranger', scope: 'runtime-read', target: null },
  ] satisfies Parameters<typeof access>[0][])
    await expect(access(request)).rejects.toThrow('runtime-owner-access-denied');
});

test('a caller declared in several entries is routed each operation once', () => {
  const declaration = runtimeOwnerDeclaration({
    descriptorPath: '/etc/stitchdevkit/runtime-owner.descriptor.json',
    socketPath: '/run/stitchdevkit/runtime-owner.sock',
    callers:
      HostAppsProfileSchema.parse({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-alpha',
        environment: 'development',
        stateRoot: '/var/lib/example',
        runtimeOwnerService: {
          nodeConfigFile: '/etc/wire.json',
          callers: [
            ...callers,
            { caller: 'observer', scopes: ['dev-stand-pin'], targets: ['stand-c'] },
          ],
        },
      }).runtimeOwnerService?.callers ?? [],
  });
  const grants = JSON.stringify(declaration).match(/"caller":"observer"/g) ?? [];
  const pinGrants =
    JSON.stringify(declaration).match(/"operation":"dev-stand-(pin|unpin)"/g) ?? [];
  expect(pinGrants).toHaveLength(2);
  const pinGrantProbes =
    JSON.stringify(declaration).match(
      /"caller":"observer","scope":\{"kind":"operation","operation":"dev-stand-pin-grants"\}/g,
    ) ?? [];
  expect(pinGrantProbes).toHaveLength(1);
  expect(
    JSON.stringify(declaration).includes(
      '"caller":"reader","scope":{"kind":"operation","operation":"dev-stand-pin-grants"}',
    ),
  ).toBe(false);
  expect(grants.length).toBeGreaterThan(2);
});
