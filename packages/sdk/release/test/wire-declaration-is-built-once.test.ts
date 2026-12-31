import { expect, test } from 'bun:test';
import { LOG_FOLLOW_STREAM_LIMITS } from '../src/log-follow/policy.ts';
import {
  NodeObservationServiceSchema,
  nodeObservationDeclaration,
} from '../src/node/observation/declaration.ts';
import {
  type WireServiceCaller,
  wireDeclarationFile,
} from '../src/node/service/wire-declaration.ts';
import {
  WireServicesProfileSchema,
  wireServiceDeclaration,
} from '../src/node/service/wire-service-policy.ts';
import {
  RuntimeOwnerServiceSchema,
  runtimeOwnerDeclaration,
} from '../src/runtime/owner/owner-declaration.ts';
import { descriptor, SERVICE } from './fixtures/wire-service-node.ts';

const THIRTY_TWO = 'a'.repeat(32);
const THIRTY_THREE = 'a'.repeat(33);

const profile = (caller: string) =>
  WireServicesProfileSchema.safeParse({
    nodeConfigFile: '/etc/wire.json',
    namespaces: ['fixture-app.'],
    ceiling: {
      maxInflight: 8,
      requestBytes: 1 << 20,
      responseBytes: 1 << 20,
      timeoutMs: 30_000,
    },
    policies: [{ service: '*.campaigns', readers: [caller], writers: [] }],
  });

test('a caller is a Wire node id of at most 32 characters, wherever a node names one', () => {
  expect(profile(THIRTY_TWO).success).toBe(true);
  expect(profile(THIRTY_THREE).success).toBe(false);

  const observation = (caller: string) =>
    NodeObservationServiceSchema.safeParse({
      nodeConfigFile: '/etc/wire.json',
      callers: [caller],
    });
  expect(observation(THIRTY_TWO).success).toBe(true);
  expect(observation(THIRTY_THREE).success).toBe(false);

  const owner = (caller: string) =>
    RuntimeOwnerServiceSchema.safeParse({
      nodeConfigFile: '/etc/wire.json',
      callers: [{ caller, scopes: ['runtime-read'], targets: ['app'] }],
    });
  expect(owner(THIRTY_TWO).success).toBe(true);
  expect(owner(THIRTY_THREE).success).toBe(false);
});

const base = {
  service: SERVICE,
  descriptorPath: '/services/d.json',
  socketPath: '/run/app/w.sock',
  endpointPath: '/wire',
  maxInflight: 1,
  limits: { requestBytes: 1, responseBytes: 1, timeoutMs: 1 },
};
const read = (caller: string): WireServiceCaller => ({
  caller,
  scope: { kind: 'service-read' },
});

test('the one builder refuses a caller the agent would not know and the same scope granted twice', () => {
  expect(() => wireDeclarationFile({ ...base, callers: [read(THIRTY_THREE)] })).toThrow(
    'callers.0.caller',
  );
  expect(() =>
    wireDeclarationFile({ ...base, callers: [read('m5'), read('m5')] }),
  ).toThrow(`wire-service-caller-duplicate: ${SERVICE} grants m5 the same scope twice`);
  /* The same node on another scope is a different grant. */
  expect(
    wireDeclarationFile({
      ...base,
      callers: [
        read('m5'),
        { caller: 'm5', scope: { kind: 'operation', operation: 'send' } },
      ],
    }).callers,
  ).toHaveLength(2);
});

test('a socket path the agent finds too long is refused with what to do about it', () => {
  const tooLong = `/${'é'.repeat(51)}/s`;
  expect(() =>
    wireDeclarationFile({ ...base, socketPath: tooLong, callers: [read('m5')] }),
  ).toThrow(/binding\.socketPath: .*103 UTF-8 bytes.*shorter state root/);
  /* The negative control: another refusal of the same field says nothing about the root. */
  let relative = '';
  try {
    wireDeclarationFile({ ...base, socketPath: 'run/app.sock', callers: [read('m5')] });
  } catch (error) {
    relative = error instanceof Error ? error.message : String(error);
  }
  expect(relative).toContain('binding.socketPath');
  expect(relative).not.toContain('shorter state root');
});

test('a node policy that lists a reader twice is refused before anything is written', () => {
  const duplicated = WireServicesProfileSchema.parse({
    nodeConfigFile: '/etc/wire.json',
    namespaces: ['fixture-app.'],
    ceiling: {
      maxInflight: 8,
      requestBytes: 1 << 20,
      responseBytes: 1 << 20,
      timeoutMs: 30_000,
    },
    policies: [{ service: '*.campaigns', readers: ['m5', 'm5'], writers: [] }],
  });
  expect(() =>
    wireServiceDeclaration({
      profile: duplicated,
      descriptor: descriptor(),
      service: SERVICE,
      descriptorPath: '/services/d.json',
      socketPath: '/run/app/w.sock',
      endpointPath: '/wire',
    }),
  ).toThrow('wire-service-caller-duplicate');
});

test('every publisher produces the document in the builder shape', () => {
  const shapes = [
    nodeObservationDeclaration({
      descriptorPath: '/services/o.json',
      socketPath: '/run/o.sock',
      nodeId: 'm5',
      callers: ['m5'],
    }),
    runtimeOwnerDeclaration({
      descriptorPath: '/services/r.json',
      socketPath: '/run/r.sock',
      callers: [{ caller: 'm5', scopes: ['runtime-read'], targets: ['app'] }],
    }),
    wireDeclarationFile({
      ...base,
      streamLimits: LOG_FOLLOW_STREAM_LIMITS,
      callers: [read('m5')],
    }),
  ].map((declaration) => ({
    top: Object.keys(declaration),
    binding: Object.keys(declaration.binding),
    limits: Object.keys(declaration.binding.limits),
  }));
  const [first, ...rest] = shapes;
  if (!first) throw new Error('no publisher shape');
  expect(rest).toHaveLength(2);
  for (const shape of rest) expect(shape).toEqual(first);
});
