import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import {
  type WireServicesProfile,
  WireServicesProfileSchema,
  wireServiceDeclaration,
} from '../src/node/service/wire-service-policy.ts';
import { runNodeWireServiceStatus } from '../src/node/service/wire-service-status-cli.ts';
import { runNodeServiceWithdraw } from '../src/node/service/withdraw-cli.ts';
import {
  declareArgs,
  descriptor,
  node,
  operation,
  POLICY,
  run,
  SERVICE,
} from './fixtures/wire-service-node.ts';

test('node write policy accepts native numeric/dotted operation ids and refuses uppercase', () => {
  const policy = (operation: string) => ({
    nodeConfigFile: '/etc/wire.json',
    namespaces: ['fixture.'],
    ceiling: { maxInflight: 1, requestBytes: 1024, responseBytes: 1024, timeoutMs: 1000 },
    policies: [
      {
        service: 'fixture.*',
        readers: [],
        writers: [{ caller: 'reader-node', operations: [operation] }],
      },
    ],
  });
  expect(WireServicesProfileSchema.safeParse(policy('1.action')).success).toBe(true);
  expect(WireServicesProfileSchema.safeParse(policy('Action')).success).toBe(false);
});

function policyProfile(
  patch: Partial<WireServicesProfile> = {},
  policies: WireServicesProfile['policies'] = [
    {
      service: '*.campaigns',
      readers: ['reader-node'],
      writers: [{ caller: 'operator-node', operations: ['send'] }],
    },
  ],
): WireServicesProfile {
  return WireServicesProfileSchema.parse({
    nodeConfigFile: '/etc/fixture-wire.json',
    namespaces: ['fixture-app.'],
    ceiling: {
      maxInflight: 8,
      requestBytes: 1_048_576,
      responseBytes: 1_048_576,
      timeoutMs: 30_000,
    },
    policies,
    ...patch,
  });
}

function declare(
  profile: WireServicesProfile,
  override: Partial<Parameters<typeof wireServiceDeclaration>[0]> = {},
) {
  return wireServiceDeclaration({
    profile,
    descriptor: descriptor(),
    service: SERVICE,
    descriptorPath: '/services/descriptor.json',
    socketPath: '/run/app/wire.sock',
    endpointPath: '/v1/campaigns',
    ...override,
  });
}

test('callers come from the node policy alone: readers read, a writer is allowed the operations it names', () => {
  const declaration = declare(policyProfile());
  expect(declaration.callers).toEqual([
    { caller: 'reader-node', scope: { kind: 'service-read' } },
    { caller: 'operator-node', scope: { kind: 'operation', operation: 'send' } },
  ]);
  expect(declaration.binding).toMatchObject({
    service: SERVICE,
    endpointPath: '/v1/campaigns',
    maxInflight: 4,
    limits: { requestBytes: 350_000, responseBytes: 4096, timeoutMs: 5_000 },
  });
});

test('a service that exchanges little does not inherit the room another one needs', () => {
  const small = declare(
    policyProfile({}, [
      { service: '*.campaigns', readers: ['reader-node'], writers: [] },
    ]),
    {
      descriptor: descriptor({
        operations: [operation('status', '/status', 'read', 512)],
      }),
      service: SERVICE,
    },
  );
  expect(small.binding.limits.requestBytes).toBe(512);
  expect(small.callers).toEqual([
    { caller: 'reader-node', scope: { kind: 'service-read' } },
  ]);
});

test('every way a descriptor or a name can fall outside the policy is a refusal that names it', () => {
  const profile = policyProfile();
  expect(() => declare(profile, { service: 'other-app.campaigns' })).toThrow(
    'wire-service-outside-namespace',
  );
  expect(() =>
    declare(
      policyProfile({}, [
        { service: '*.reports', readers: ['reader-node'], writers: [] },
      ]),
    ),
  ).toThrow('wire-service-policy-absent');
  expect(() =>
    declare(
      policyProfile({}, [
        { service: '*.campaigns', readers: ['reader-node'], writers: [] },
        { service: 'fixture-app.*', readers: ['reader-node'], writers: [] },
      ]),
    ),
  ).toThrow('wire-service-policy-ambiguous');
  expect(() =>
    declare(profile, { descriptor: descriptor({ service: 'fixture-app.other' }) }),
  ).toThrow('wire-service-descriptor-service-mismatch');
  /* A grant on an operation the descriptor does not carry as `write`: a read one, and one that is not there. */
  expect(() =>
    declare(
      policyProfile({}, [
        {
          service: '*.campaigns',
          readers: [],
          writers: [{ caller: 'operator-node', operations: ['status'] }],
        },
      ]),
    ),
  ).toThrow('wire-service-write-operation-unknown');
  expect(() =>
    declare(
      policyProfile({}, [
        {
          service: '*.campaigns',
          readers: [],
          writers: [{ caller: 'operator-node', operations: ['missing'] }],
        },
      ]),
    ),
  ).toThrow('wire-service-write-operation-unknown');
  expect(() => declare(profile, { endpointPath: 'v1/campaigns' })).toThrow(
    'wire-declaration-refused',
  );
});

test('a descriptor above the node ceiling is refused for the figure that is above it, never clipped', () => {
  const ceiling = (patch: Partial<WireServicesProfile['ceiling']>) =>
    policyProfile({ ceiling: { ...policyProfile().ceiling, ...patch } });
  expect(() => declare(ceiling({ requestBytes: 100_000 }))).toThrow(
    'wire-service-above-node-ceiling: fixture-app.campaigns asks for requestBytes 350000',
  );
  expect(() => declare(ceiling({ maxInflight: 2 }))).toThrow('asks for maxInflight 4');
  expect(() => declare(ceiling({ responseBytes: 1024 }))).toThrow(
    'asks for responseBytes 4096',
  );
  expect(() => declare(ceiling({ timeoutMs: 1_000 }))).toThrow('asks for timeoutMs 5000');
});

test('a policy that admits nobody does not parse, and a pattern is names with * for one label', () => {
  expect(() =>
    policyProfile({}, [{ service: '*.campaigns', readers: [], writers: [] }]),
  ).toThrow('at least one reader or writer');
  expect(() =>
    policyProfile({}, [{ service: '*campaigns', readers: ['reader-node'], writers: [] }]),
  ).toThrow('wire service pattern');
});

test('declare lists the service beside the others, is idempotent, and withdraw takes back exactly that', async () => {
  const n = await node();
  try {
    await n.writeProfile(POLICY);
    const declarationFile = path.join(n.paths.serviceRoot, `${SERVICE}.json`);

    const checked = await run(runNodeServiceDeclare, n.root, declareArgs(n, ['--check']));
    expect(checked).toMatchObject({ status: 'would-publish', callers: 2 });
    expect(await Bun.file(declarationFile).exists()).toBe(false);

    const first = await run(runNodeServiceDeclare, n.root, declareArgs(n));
    expect(first).toMatchObject({ status: 'published', callers: 2, listing: 'listed' });
    const declaration = JSON.parse(await readFile(declarationFile, 'utf8'));
    expect(declaration.binding.socketPath).toBe(n.socketPath);
    expect(declaration.callers).toEqual([
      { caller: 'reader-node', scope: { kind: 'service-read' } },
      { caller: 'operator-node', scope: { kind: 'operation', operation: 'send' } },
    ]);
    expect(JSON.parse(await readFile(n.wire, 'utf8'))).toEqual({
      untouched: { keep: 7 },
      services: { descriptors: ['/another/service.json', declarationFile] },
    });

    /* The same declaration again writes nothing the wire agent watches. */
    const before = (await stat(declarationFile)).mtimeMs;
    const wireBefore = (await stat(n.wire)).mtimeMs;
    const second = await run(runNodeServiceDeclare, n.root, declareArgs(n));
    expect(second).toMatchObject({ status: 'published', listing: 'already-listed' });
    expect((await stat(declarationFile)).mtimeMs).toBe(before);
    expect((await stat(n.wire)).mtimeMs).toBe(wireBefore);

    const journal = (
      await readFile(path.join(n.paths.stateRoot, 'wire-service-journal.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(journal.map((entry) => entry.action)).toEqual(['declare', 'declare']);

    const withdrawn = await run(runNodeServiceWithdraw, n.root, ['--service', SERVICE]);
    expect(withdrawn).toMatchObject({ status: 'withdrawn' });
    expect(await Bun.file(declarationFile).exists()).toBe(false);
    expect(
      await Bun.file(
        path.join(n.paths.serviceRoot, `${SERVICE}.descriptor.json`),
      ).exists(),
    ).toBe(false);
    expect(JSON.parse(await readFile(n.wire, 'utf8'))).toEqual({
      untouched: { keep: 7 },
      services: { descriptors: ['/another/service.json'] },
    });
    expect(
      await run(runNodeServiceWithdraw, n.root, ['--service', SERVICE]),
    ).toMatchObject({
      status: 'not-published',
    });
  } finally {
    n.listener.stop(true);
  }
});

test('nothing is written when the node has no policy for the service, none at all, or the socket is not private', async () => {
  const n = await node();
  try {
    const declarationFile = path.join(n.paths.serviceRoot, `${SERVICE}.json`);
    await n.writeProfile(undefined);
    expect(await run(runNodeServiceDeclare, n.root, declareArgs(n))).toMatchObject({
      status: 'not-declared',
    });

    await n.writeProfile({
      ...POLICY,
      policies: [{ service: '*.reports', readers: ['reader-node'], writers: [] }],
    });
    await expect(run(runNodeServiceDeclare, n.root, declareArgs(n))).rejects.toThrow(
      'wire-service-policy-absent',
    );

    await n.writeProfile(POLICY);
    await chmod(n.socketDirectory, 0o755);
    await expect(run(runNodeServiceDeclare, n.root, declareArgs(n))).rejects.toThrow(
      'wire-service-socket-not-private',
    );
    await chmod(n.socketDirectory, 0o700);
    await expect(
      run(runNodeServiceDeclare, n.root, [
        ...declareArgs(n).slice(0, 5),
        path.join(n.socketDirectory, 'absent.sock'),
        '--endpoint-path',
        '/v1/campaigns',
      ]),
    ).rejects.toThrow('wire-service-socket-timeout');
    await writeFile(path.join(n.socketDirectory, 'plain'), 'not a socket');
    await expect(
      run(runNodeServiceDeclare, n.root, [
        ...declareArgs(n).slice(0, 5),
        path.join(n.socketDirectory, 'plain'),
        '--endpoint-path',
        '/v1/campaigns',
      ]),
    ).rejects.toThrow('wire-service-socket-not-private');

    expect(await Bun.file(declarationFile).exists()).toBe(false);
    expect(JSON.parse(await readFile(n.wire, 'utf8')).services.descriptors).toEqual([
      '/another/service.json',
    ]);
  } finally {
    n.listener.stop(true);
  }
});

test('--check names what it needs when the socket is missing or not private, and a declaration does not mention --check', async () => {
  const n = await node();
  try {
    await n.writeProfile(POLICY);
    const absent = path.join(n.socketDirectory, 'absent.sock');
    const withSocket = (socket: string, flags: string[]) =>
      declareArgs(n, flags).map((word) => (word === n.socketPath ? socket : word));
    await expect(
      run(runNodeServiceDeclare, n.root, withSocket(absent, ['--check'])),
    ).rejects.toThrow(
      /wire-service-socket-timeout.*--check needs the service already listening on its private socket \(mode 0600, in a directory 0700/,
    );
    await chmod(n.socketDirectory, 0o755);
    await expect(
      run(runNodeServiceDeclare, n.root, declareArgs(n, ['--check'])),
    ).rejects.toThrow(/wire-service-socket-not-private.*--check needs the service/);
    /* The negative control: without --check the same refusals do not talk about it. */
    const refusal = async (args: string[]) => {
      try {
        await run(runNodeServiceDeclare, n.root, args);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return '';
    };
    const notPrivate = await refusal(declareArgs(n));
    expect(notPrivate).toContain('wire-service-socket-not-private');
    expect(notPrivate).not.toContain('--check');
    await chmod(n.socketDirectory, 0o700);
    const timeout = await refusal(withSocket(absent, []));
    expect(timeout).toContain('wire-service-socket-timeout');
    expect(timeout).not.toContain('--check');
    /* And a listening private socket passes the check. */
    expect(
      await run(runNodeServiceDeclare, n.root, declareArgs(n, ['--check'])),
    ).toMatchObject({ status: 'would-publish' });
  } finally {
    n.listener.stop(true);
  }
});

test('the status names a published service, shows it unavailable once its socket is gone, and forgets it when withdrawn', async () => {
  const n = await node();
  const read = async () => {
    const output: string[] = [];
    await runNodeWireServiceStatus({
      targetRoot: n.root,
      args: [],
      write: (value) => output.push(value),
    });
    return JSON.parse(output.join(''));
  };
  try {
    await n.writeProfile(undefined);
    expect(await read()).toMatchObject({ status: 'not-declared' });

    await n.writeProfile(POLICY);
    expect(await read()).toEqual({
      schema: 'node-wire-service-status/v1',
      status: 'read',
      services: [],
      unreadable: [],
    });

    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    const published = await read();
    expect(published.services).toEqual([
      {
        service: SERVICE,
        declarationPath: path.join(
          hostAppsPlatformPaths({ targetRoot: n.root }).serviceRoot,
          `${SERVICE}.json`,
        ),
        descriptor: 'present',
        inNodeConfig: true,
        agent: 'unknown',
        agentDetail:
          'the node profile names no wire agent socket (releaseLifecycleTransport.socketPath)',
        socket: 'listening',
        callers: 2,
      },
    ]);

    /* The application stops: the service is still published, and says it cannot be answered. */
    n.listener.stop(true);
    await rm(n.socketPath, { force: true });
    expect((await read()).services[0]).toMatchObject({
      socket: 'absent',
      inNodeConfig: true,
    });

    await run(runNodeServiceWithdraw, n.root, ['--service', SERVICE]);
    expect((await read()).services).toEqual([]);
  } finally {
    n.listener.stop(true);
  }
});

test('a service that is declared again for another revision holds that revision bytes, and an earlier one again holds the earlier bytes', async () => {
  const n = await node();
  const sha = async (file: string) =>
    createHash('sha256')
      .update(await readFile(file))
      .digest('hex');
  try {
    await n.writeProfile(POLICY);
    const files = {
      declaration: path.join(n.paths.serviceRoot, `${SERVICE}.json`),
      descriptor: path.join(n.paths.serviceRoot, `${SERVICE}.descriptor.json`),
    };
    const next = path.join(n.root, 'descriptor-next.json');
    await writeFile(next, JSON.stringify({ ...descriptor(), revision: '2' }));

    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    const earlier = {
      declaration: await sha(files.declaration),
      descriptor: await sha(files.descriptor),
    };

    await run(runNodeServiceDeclare, n.root, [
      ...declareArgs(n).map((word) => (word === n.descriptorFile ? next : word)),
    ]);
    expect(await sha(files.descriptor)).not.toBe(earlier.descriptor);

    /* The earlier revision becomes the active one again, as a rollback does. */
    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    expect({
      declaration: await sha(files.declaration),
      descriptor: await sha(files.descriptor),
    }).toEqual(earlier);

    await run(runNodeServiceWithdraw, n.root, ['--service', SERVICE]);
    expect(await Bun.file(files.declaration).exists()).toBe(false);
    expect(await Bun.file(files.descriptor).exists()).toBe(false);
  } finally {
    n.listener.stop(true);
  }
});
