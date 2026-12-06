import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parseServiceDeclaration,
  SERVICE_MAX_INFLIGHT,
  SERVICE_MAX_REQUEST_BYTES,
  SERVICE_MAX_RESPONSE_BYTES,
  SERVICE_MAX_TIMEOUT_MS,
} from '@stitchwire/client/contracts';
import { WireServiceSchema } from '../src/contract/wire-service-contract.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import {
  type WireServiceCaller,
  wireDeclarationFile,
} from '../src/node/service/wire-declaration.ts';
import {
  type WireServicesProfile,
  WireServicesProfileSchema,
  wireServiceDeclaration,
} from '../src/node/service/wire-service-policy.ts';
import {
  declareArgs,
  descriptor,
  node,
  operation,
  POLICY,
  run,
  SERVICE,
} from './fixtures/wire-service-node.ts';

/*
 * The wire agent parses every declaration it loads with the StitchWire client's `parseServiceDeclaration`
 * and the descriptor with its `ServiceDescriptorSchema`. A document that function refuses is not a
 * service: the agent reports it invalid and nobody can call it, while a publisher that only looked at
 * the first character of the endpoint had already written the files, listed them and said "published".
 * The publisher asks the same function first, so the refusal comes before the first byte is written and
 * in the agent's own words.
 */
const TOO_LONG = `/${'a'.repeat(512)}`;
const AT_LIMIT = `/${'a'.repeat(511)}`;

const REFUSED_ENDPOINTS: Array<[string, string]> = [
  ['the root', '/'],
  ['an empty segment', '/a//b'],
  ['a trailing slash', '/v1/campaigns/'],
  ['a parent segment', '/a/../b'],
  ['a current-directory segment', '/a/./b'],
  ['more than 512 characters', TOO_LONG],
  ['no leading slash', 'v1/campaigns'],
  ['a character outside the route alphabet', '/a b'],
];

/** The endpoint argument of a `node-service-declare` command line, replaced. */
function withEndpoint(args: string[], endpoint: string): string[] {
  const at = args.indexOf('--endpoint-path');
  return args.map((word, index) => (index === at + 1 ? endpoint : word));
}

/** Everything a declaration may touch, as bytes: the service root, the wire configuration, the journal. */
async function snapshot(n: Awaited<ReturnType<typeof node>>) {
  const files: Record<string, string> = {};
  const root = n.paths.serviceRoot;
  for (const name of (await readdir(root).catch(() => [])).sort())
    files[name] = await readFile(path.join(root, name), 'utf8');
  return {
    files,
    wire: await readFile(n.wire, 'utf8'),
    journal: await Bun.file(path.join(n.paths.stateRoot, 'wire-service-journal.jsonl'))
      .text()
      .catch(() => null),
  };
}

function profile(patch: Record<string, unknown> = {}): WireServicesProfile {
  return WireServicesProfileSchema.parse({ ...POLICY, ...patch });
}

function declare(endpointPath: string, socketPath = '/run/app/wire.sock') {
  return wireServiceDeclaration({
    profile: profile(),
    descriptor: descriptor(),
    service: SERVICE,
    descriptorPath: '/services/descriptor.json',
    socketPath,
    endpointPath,
  });
}

describe('an endpoint the wire agent would refuse', () => {
  for (const [why, endpoint] of REFUSED_ENDPOINTS) {
    test(`${why} is refused by check and by publish with the agent's reason, and nothing changes`, async () => {
      const n = await node();
      try {
        await n.writeProfile(POLICY);
        /* The reason is the client function's, not a sentence of ours. */
        const reason = parseServiceDeclaration({
          binding: {
            service: SERVICE,
            descriptorPath: path.join(n.paths.serviceRoot, `${SERVICE}.descriptor.json`),
            socketPath: n.socketPath,
            endpointPath: endpoint,
            maxInflight: 4,
            limits: { requestBytes: 350_000, responseBytes: 4096, timeoutMs: 5_000 },
          },
          callers: [],
        });
        if (reason.ok) throw new Error(`the client accepts ${endpoint}`);
        expect(reason.detail).toContain('binding.endpointPath');

        /* Nothing published yet: nothing may appear. */
        const empty = await snapshot(n);
        for (const flags of [['--check'], []])
          await expect(
            run(
              runNodeServiceDeclare,
              n.root,
              withEndpoint(declareArgs(n, flags), endpoint),
            ),
          ).rejects.toThrow(reason.detail);
        expect(await snapshot(n)).toEqual(empty);
        expect(empty.files).toEqual({});

        /* Something published: its descriptor, declaration, listing and journal stay byte for byte. */
        await run(runNodeServiceDeclare, n.root, declareArgs(n));
        const published = await snapshot(n);
        expect(Object.keys(published.files).sort()).toEqual([
          `${SERVICE}.descriptor.json`,
          `${SERVICE}.json`,
        ]);
        for (const flags of [['--check'], []])
          await expect(
            run(
              runNodeServiceDeclare,
              n.root,
              withEndpoint(declareArgs(n, flags), endpoint),
            ),
          ).rejects.toThrow(reason.detail);
        expect(await snapshot(n)).toEqual(published);
      } finally {
        n.listener.stop(true);
      }
    });
  }

  test('a socket path that is not absolute is refused the same way, before the socket is looked for', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const before = await snapshot(n);
      const relative = declareArgs(n).map((word) =>
        word === n.socketPath ? 'run/w.sock' : word,
      );
      for (const flags of [['--check'], []])
        await expect(
          run(runNodeServiceDeclare, n.root, [...relative, ...flags]),
        ).rejects.toThrow('binding.socketPath');
      expect(await snapshot(n)).toEqual(before);
    } finally {
      n.listener.stop(true);
    }
  });

  test('an operation path the agent would refuse stops the descriptor before anything is written', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const before = await snapshot(n);
      for (const bad of ['/a//b', '/a/../b', '/a/', '/']) {
        await Bun.write(
          n.descriptorFile,
          JSON.stringify(
            descriptor({ operations: [operation('status', bad, 'read', 1024)] }),
          ),
        );
        for (const flags of [['--check'], []])
          await expect(
            run(runNodeServiceDeclare, n.root, declareArgs(n, flags)),
          ).rejects.toThrow('operations.0.path');
      }
      expect(await snapshot(n)).toEqual(before);
    } finally {
      n.listener.stop(true);
    }
  });
});

describe('an endpoint the wire agent accepts', () => {
  for (const endpoint of ['/wire', '/v1/a.b', '/v1.2/a_b-c', AT_LIMIT]) {
    test(`${endpoint.length > 40 ? 'a 512-character path' : endpoint} passes check and publish and is written as given`, async () => {
      const n = await node();
      try {
        await n.writeProfile(POLICY);
        expect(
          await run(
            runNodeServiceDeclare,
            n.root,
            withEndpoint(declareArgs(n, ['--check']), endpoint),
          ),
        ).toMatchObject({ status: 'would-publish' });
        expect(
          await run(
            runNodeServiceDeclare,
            n.root,
            withEndpoint(declareArgs(n), endpoint),
          ),
        ).toMatchObject({ status: 'published', listing: 'listed' });
        const written = JSON.parse(
          await readFile(path.join(n.paths.serviceRoot, `${SERVICE}.json`), 'utf8'),
        );
        expect(written.binding.endpointPath).toBe(endpoint);
        /* What was written is what the agent's own function accepts. */
        expect(parseServiceDeclaration(written).ok).toBe(true);
      } finally {
        n.listener.stop(true);
      }
    });
  }
});

describe('every publisher builds through the agent function', () => {
  test('the policy declaration refuses what the builder refuses, with the client reason', () => {
    for (const [, endpoint] of REFUSED_ENDPOINTS)
      expect(() => declare(endpoint)).toThrow('wire-declaration-refused');
    expect(() => declare('/wire').binding).not.toThrow();
    expect(declare('/v1/a.b').binding.endpointPath).toBe('/v1/a.b');
    expect(() => declare('/wire', 'run/app.sock')).toThrow('binding.socketPath');
  });

  test('the builder used by the node own doors refuses the same documents', () => {
    const base = {
      service: SERVICE,
      descriptorPath: '/services/d.json',
      socketPath: '/run/app/w.sock',
      maxInflight: 1,
      limits: { requestBytes: 1, responseBytes: 1, timeoutMs: 1 },
      callers: [
        { caller: 'zeta', scope: { kind: 'service-read' } },
      ] satisfies WireServiceCaller[],
    };
    for (const [, endpoint] of REFUSED_ENDPOINTS)
      expect(() => wireDeclarationFile({ ...base, endpointPath: endpoint })).toThrow(
        'binding.endpointPath',
      );
    expect(
      wireDeclarationFile({ ...base, endpointPath: '/wire' }).binding.endpointPath,
    ).toBe('/wire');
  });

  test('the application contract takes the same endpoint rule', () => {
    const service = (endpointPath: string) =>
      WireServiceSchema.safeParse({
        id: 'fixture.api',
        descriptor: 'wire/descriptor.json',
        endpointPath,
        socketEnvironment: 'FIXTURE_WIRE_SOCKET',
      });
    for (const [, endpoint] of REFUSED_ENDPOINTS)
      expect(service(endpoint).success).toBe(false);
    for (const endpoint of ['/wire', '/v1/a.b', AT_LIMIT])
      expect(service(endpoint).success).toBe(true);
  });
});

describe('the node ceiling', () => {
  test('cannot allow more than the Wire protocol does', () => {
    const ceiling = {
      maxInflight: SERVICE_MAX_INFLIGHT,
      requestBytes: SERVICE_MAX_REQUEST_BYTES,
      responseBytes: SERVICE_MAX_RESPONSE_BYTES,
      timeoutMs: SERVICE_MAX_TIMEOUT_MS,
    };
    expect(WireServicesProfileSchema.safeParse({ ...POLICY, ceiling }).success).toBe(
      true,
    );
    for (const [name, limit] of Object.entries(ceiling))
      expect(
        WireServicesProfileSchema.safeParse({
          ...POLICY,
          ceiling: { ...ceiling, [name]: limit + 1 },
        }).success,
      ).toBe(false);
  });
});
