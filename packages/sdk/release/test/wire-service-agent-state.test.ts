import { expect, test } from 'bun:test';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import {
  type WireAgentDeclarations,
  type WireAgentReader,
  type WireAgentSnapshot,
  wireAgentFact,
} from '../src/node/service/wire-agent-state.ts';
import { readWireServiceStatus } from '../src/node/service/wire-service-status.ts';
import { fakeWireAgent } from './fixtures/wire-agent-fake.ts';
import { declareArgs, node, POLICY, run, SERVICE } from './fixtures/wire-service-node.ts';

const REFUSAL = String.raw`binding.endpointPath: must match /^\/[a-zA-Z0-9/_-]+$/`;

const declarations = (
  patch: Partial<WireAgentDeclarations> = {},
): WireAgentDeclarations => ({ descriptors: [], refused: [], lanes: [], ...patch });

test('the agent fact is the agent state of the file, the reason it gave, and unknown when it could not be asked', () => {
  const file = '/services/a.json';
  const entry = (
    state: WireAgentDeclarations['descriptors'][number]['state'],
    detail: string | null,
  ) => ({ path: file, state, service: 'a.b', callers: 1, detail });
  const fact = (snapshot: Parameters<typeof wireAgentFact>[0]) =>
    wireAgentFact(snapshot, file);
  const read = (patch: Partial<WireAgentDeclarations>): WireAgentSnapshot => ({
    kind: 'read',
    declarations: declarations(patch),
  });
  expect(fact(read({ descriptors: [entry('loaded', null)] }))).toEqual({
    agent: 'loaded',
  });
  expect(fact(read({ descriptors: [entry('invalid', REFUSAL)] }))).toEqual({
    agent: 'invalid',
    agentDetail: REFUSAL,
  });
  expect(fact(read({ descriptors: [entry('missing', 'ENOENT')] }))).toEqual({
    agent: 'missing',
    agentDetail: 'ENOENT',
  });
  expect(
    fact(read({ descriptors: [entry('unrecognized', 'new loading phase')] })),
  ).toEqual({ agent: 'unknown', agentDetail: 'new loading phase' });
  expect(
    fact(
      read({
        refused: [
          { path: file, service: 'a.b', detail: 'outside the service namespaces' },
        ],
      }),
    ),
  ).toEqual({ agent: 'refused', agentDetail: 'outside the service namespaces' });
  expect(
    fact(read({ descriptors: [{ ...entry('loaded', null), path: '/other.json' }] })),
  ).toMatchObject({ agent: 'absent' });
  expect(fact({ kind: 'unavailable', reason: 'ECONNREFUSED' })).toEqual({
    agent: 'unknown',
    agentDetail: 'ECONNREFUSED',
  });
});

test('the status says what the agent did with a declaration: loaded, refused with its reason, or unknown when it cannot answer', async () => {
  const n = await node();
  try {
    await n.writeProfile(POLICY, {
      releaseLifecycleTopic: 'release.fixture.lifecycle',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath: '/run/fixture-wire-agent.sock',
      },
    });
    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: n.root });
    const profile = await readHostAppsProfile({ profileFile: paths.profileFile });
    const status = async (agent: WireAgentReader) => {
      const answer = await readWireServiceStatus({
        profile,
        paths,
        targetRoot: n.root,
        agent,
      });
      if (answer.status !== 'read') throw new Error('status not read');
      const [service] = answer.services;
      if (!service) throw new Error('service missing');
      return service;
    };

    const refused = new Map([[SERVICE, REFUSAL]]);
    const asked: string[] = [];
    const loaded = fakeWireAgent({ configFile: n.wire });
    expect(
      await status((socket) => {
        asked.push(socket);
        return loaded(socket);
      }),
    ).toMatchObject({ agent: 'loaded', inNodeConfig: true, socket: 'listening' });
    expect(asked).toEqual(['/run/fixture-wire-agent.sock']);

    /* Written, listed and listening: the three facts that used to read as healthy. */
    const rejected = await status(fakeWireAgent({ configFile: n.wire, refused }));
    expect(rejected).toMatchObject({
      agent: 'invalid',
      agentDetail: REFUSAL,
      inNodeConfig: true,
      descriptor: 'present',
      socket: 'listening',
    });

    expect(
      await status(async () => {
        throw new Error('Local Wire transport failed');
      }),
    ).toMatchObject({ agent: 'unknown', agentDetail: 'Local Wire transport failed' });
  } finally {
    n.listener.stop(true);
  }
});
