import { expect, test } from 'bun:test';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import path from 'node:path';
import type { WireClient } from '@stitchwire/client';
import { createServiceIngress, serviceCaller } from '@stitchwire/client/server';
import { createHandler } from 'stitchkit/server';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createConsumerUpdateAuthorityClient } from '../src/consumer-update/authority-client.ts';
import { CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR } from '../src/consumer-update/authority-descriptor.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
  CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES,
  CONSUMER_UPDATE_AUTHORITY_REVISION,
  CONSUMER_UPDATE_AUTHORITY_SERVICE,
} from '../src/consumer-update/authority-policy.ts';
import { consumerUpdateAuthorityService } from '../src/consumer-update/authority-service.ts';
import { NODE_OBSERVATION_INGRESS_PATH } from '../src/node/observation/policy.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { RUNTIME_OWNER_INGRESS_PATH } from '../src/runtime/owner/owner-policy.ts';
import {
  consumerOwnerAdmissionFixture,
  consumerOwnerReadHandlers,
  consumerOwnerRuntimeFixture,
} from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();
async function temporary() {
  const root = await tempRoot('consumer-owner-service-');
  return root;
}
function envelope(caller: string, request: unknown) {
  return {
    v: 1,
    id: crypto.randomUUID(),
    caller,
    service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
    revision: CONSUMER_UPDATE_AUTHORITY_REVISION,
    operation: 'issue',
    payload: JSON.stringify(request),
  };
}
async function post(
  socketPath: string,
  body: unknown,
  ingressPath = CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
) {
  const raw = JSON.stringify(body);
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: ingressPath,
        method: 'POST',
        signal: AbortSignal.timeout(5_000),
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          const value = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: response.statusCode ?? 0,
            body: value ? JSON.parse(value) : null,
          });
        });
      },
    );
    request.once('error', reject);
    request.end(raw);
  });
}

test('consumer issuer descriptor exposes exactly one write operation at revision 1', () => {
  expect(CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR.service).toBe(
    'stitchdevkit.consumer-update-authority',
  );
  expect(CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR.revision).toBe('1');
  expect(CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR.operations).toHaveLength(1);
  expect(CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR.operations[0]).toMatchObject({
    id: 'issue',
    effect: 'write',
  });
});

test('issuer ingress refuses a foreign service, revision, operation, extra field and oversized payload before dispatch', async () => {
  const fixture = await consumerOwnerAdmissionFixture(await temporary());
  let calls = 0;
  const handler = async (request: Request) => {
    calls++;
    expect(serviceCaller({ req: request })?.caller).toBe('peer-one');
    return new Response('{}');
  };
  const door = createServiceIngress({
    descriptor: CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
    handler,
  });
  const send = (body: unknown) =>
    door(
      new Request('http://ingress.invalid/v1/consumer-update-authority', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    );
  const good = envelope('peer-one', fixture.request);
  for (const bad of [
    { ...good, service: 'stitchdevkit.runtime-owner' },
    { ...good, revision: '4' },
    { ...good, operation: 'start' },
    { ...good, scope: 'runtime-control' },
    { ...good, payload: 'x'.repeat(CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES + 1) },
  ])
    expect((await send(bad)).status).toBe(400);
  expect(calls).toBe(0);
  expect((await send(good)).status).toBe(200);
  expect(calls).toBe(1);
});

test('issuer handler requires a caller the node established and an exact caller grant', async () => {
  const fixture = await consumerOwnerAdmissionFixture(await temporary());
  let calls = 0;
  const handler = createHandler({
    services: [
      consumerUpdateAuthorityService({
        profile: async () => fixture.profile,
        issue: async () => {
          calls++;
          return fixture.response;
        },
      }),
    ],
  });
  const door = createServiceIngress({
    descriptor: CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
    handler,
  });
  const invoke = (caller: string, request: unknown = fixture.request) =>
    door(
      new Request('http://ingress.invalid/v1/consumer-update-authority', {
        method: 'POST',
        body: JSON.stringify(envelope(caller, request)),
      }),
    );
  /* A request that did not come through the door carries no caller, whatever headers it carries. */
  const forged = await handler(
    new Request('http://example.invalid/v1/consumer-update-authority/issue', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-consumer-update-caller': 'peer-one',
      },
      body: JSON.stringify(fixture.request),
    }),
  );
  expect(forged.status).toBe(401);
  expect((await invoke('peer-two')).status).toBe(403);
  /* A caller name the node could not have established is refused at the door, before the grant is asked. */
  expect((await invoke('a'.repeat(33))).status).toBe(400);
  expect((await invoke('Peer.One')).status).toBe(400);
  expect(
    (await invoke('peer-one', { ...fixture.request, caller: 'peer-two' })).status,
  ).toBe(400);
  expect(calls).toBe(0);
  expect((await invoke('peer-one')).status).toBe(200);
  expect(calls).toBe(1);
});

test('one resident serves distinct issuer, observation and runtime sockets with isolated routes', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  let calls = 0;
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'read.sock'),
    httpSocketPath: path.join(root, 'http.sock'),
    runtimeOwner: consumerOwnerRuntimeFixture(),
    consumerUpdateAuthority: {
      profile: async () => fixture.profile,
      issue: async (input) => {
        calls++;
        expect(input.caller).toBe('peer-one');
        expect(input.request).toEqual(fixture.request);
        return fixture.response;
      },
    },
    handlers: consumerOwnerReadHandlers(),
  });
  const issuerSocket = service.consumerUpdateAuthoritySocketPath;
  try {
    if (!issuerSocket) throw new Error('configured issuer must own a socket');
    expect(service.consumerUpdateAuthorityHttpServer?.listening).toBe(true);
    expect(
      new Set([
        service.socketPath,
        service.httpSocketPath,
        service.runtimeOwnerSocketPath,
        issuerSocket,
      ]).size,
    ).toBe(4);
    for (const socket of [service.httpSocketPath, service.runtimeOwnerSocketPath])
      expect((await post(socket, envelope('peer-one', fixture.request))).status).toBe(
        404,
      );
    for (const route of [
      `${CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH}/issue`,
      NODE_OBSERVATION_INGRESS_PATH,
      RUNTIME_OWNER_INGRESS_PATH,
    ])
      expect((await post(issuerSocket, fixture.request, route)).status).toBe(404);
    expect((await post(issuerSocket, envelope('peer-two', fixture.request))).status).toBe(
      403,
    );
    expect(
      (
        await post(
          issuerSocket,
          envelope('peer-one', { ...fixture.request, shell: 'true' }),
        )
      ).status,
    ).toBe(400);
    expect(calls).toBe(0);
    const allowed = await post(issuerSocket, envelope('peer-one', fixture.request));
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual(fixture.response);
    expect(calls).toBe(1);
    expect(service.runtimeOwnerHttpServer?.listening).toBe(true);
  } finally {
    await service.close();
  }
  for (const socket of [
    service.socketPath,
    service.httpSocketPath,
    service.runtimeOwnerSocketPath,
    issuerSocket,
  ])
    if (socket) expect(await lstat(socket).catch(() => null)).toBeNull();
});

test('unconfigured resident binds no issuer socket and reports no issuer work', async () => {
  const root = await temporary();
  const issuerSocket = path.join(root, 'issuer.sock');
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'read.sock'),
    consumerUpdateAuthoritySocketPath: issuerSocket,
    handlers: consumerOwnerReadHandlers(),
  });
  try {
    expect(service.consumerUpdateAuthorityHttpServer).toBeNull();
    expect(service.consumerUpdateAuthoritySocketPath).toBeNull();
    expect(service.inFlight().consumerUpdateAuthority).toBe(0);
    expect(await lstat(issuerSocket).catch(() => null)).toBeNull();
  } finally {
    await service.close();
  }
});

for (const occupied of ['file', 'live-socket'])
  test(`issuer bind refusal closes all started siblings and preserves a foreign ${occupied}`, async () => {
    const root = await temporary();
    const fixture = await consumerOwnerAdmissionFixture(root);
    const issuerSocket = path.join(root, 'issuer.sock');
    const foreign = createServer((_request, response) => response.end('{}'));
    if (occupied === 'file') await writeFile(issuerSocket, 'foreign-data');
    else await new Promise<void>((resolve) => foreign.listen(issuerSocket, resolve));
    const identity = await lstat(issuerSocket);
    try {
      await expect(
        startResidentNodeReadService({
          socketPath: path.join(root, 'read.sock'),
          httpSocketPath: path.join(root, 'http.sock'),
          runtimeOwnerSocketPath: path.join(root, 'runtime.sock'),
          consumerUpdateAuthoritySocketPath: issuerSocket,
          runtimeOwner: consumerOwnerRuntimeFixture(),
          consumerUpdateAuthority: {
            profile: async () => fixture.profile,
            issue: async () => fixture.response,
          },
          handlers: consumerOwnerReadHandlers(),
        }),
      ).rejects.toThrow(
        occupied === 'file'
          ? 'consumer-update-authority-http-socket-path-not-socket'
          : 'consumer-update-authority-http-service-already-running',
      );
      for (const file of ['read.sock', 'http.sock', 'runtime.sock'])
        expect(await lstat(path.join(root, file)).catch(() => null)).toBeNull();
      expect((await lstat(issuerSocket)).ino).toBe(identity.ino);
      if (occupied === 'file')
        expect(await readFile(issuerSocket, 'utf8')).toBe('foreign-data');
      else {
        expect(foreign.listening).toBe(true);
        expect((await post(issuerSocket, {})).status).toBe(200);
      }
    } finally {
      if (foreign.listening)
        await new Promise<void>((resolve) => foreign.close(() => resolve()));
    }
  });

test('issuer socket loss is required-socket loss and shutdown preserves a rebound path', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'read.sock'),
    consumerUpdateAuthority: {
      profile: async () => fixture.profile,
      issue: async () => fixture.response,
    },
    handlers: consumerOwnerReadHandlers(),
  });
  const issuerSocket = service.consumerUpdateAuthoritySocketPath;
  try {
    if (!issuerSocket) throw new Error('configured issuer must own a socket');
    await unlink(issuerSocket);
    await writeFile(issuerSocket, 'successor-data');
    expect(await service.socketLost).toBe('resident-required-socket-lost');
  } finally {
    await service.close();
  }
  if (!issuerSocket) throw new Error('configured issuer socket missing');
  expect(await readFile(issuerSocket, 'utf8')).toBe('successor-data');
  expect(await lstat(service.socketPath).catch(() => null)).toBeNull();
  expect(await lstat(service.httpSocketPath).catch(() => null)).toBeNull();
}, 5_000);

test('resident shutdown cancels issuer work and waits for its settlement', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  const entered = Promise.withResolvers<void>();
  let finished = false;
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'read.sock'),
    consumerUpdateAuthority: {
      profile: async () => fixture.profile,
      issue: async ({ signal }) => {
        if (!signal) throw new Error('issuer must receive cancellation signal');
        entered.resolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
          if (signal.aborted) resolve();
        });
        // sleeps: the handler finishes later than the abort it was told about; the delay is what is under test.
        await Bun.sleep(40);
        finished = true;
        return fixture.response;
      },
    },
    handlers: consumerOwnerReadHandlers(),
  });
  const issuerSocket = service.consumerUpdateAuthoritySocketPath;
  try {
    if (!issuerSocket) throw new Error('configured issuer must own a socket');
    const answer = post(issuerSocket, envelope('peer-one', fixture.request)).catch(
      () => null,
    );
    await entered.promise;
    expect(service.inFlight().consumerUpdateAuthority).toBe(1);
    const closing = service.close();
    expect(finished).toBe(false);
    await closing;
    await answer;
    expect(service.close()).toBe(closing);
    expect(finished).toBe(true);
    expect(service.inFlight().consumerUpdateAuthority).toBe(0);
    expect(await lstat(issuerSocket).catch(() => null)).toBeNull();
  } finally {
    await service.close();
  }
}, 5_000);

test('native authority client sends only the three lease bindings through the declared issue operation', async () => {
  const fixture = await consumerOwnerAdmissionFixture(await temporary());
  const calls: Parameters<WireClient['invokeService']>[0][] = [];
  const issuer = createConsumerUpdateAuthorityClient({
    target: 'issuer-one',
    client: {
      invokeService: async (request) => {
        calls.push(request);
        return {
          v: 7,
          traceId: crypto.randomUUID(),
          outcome: {
            status: 'response',
            delivery: 'received',
            httpStatus: 200,
            payload: JSON.stringify(fixture.response),
          },
        };
      },
      stream: () => {
        throw new Error('issuer must not use a stream');
      },
    },
  });
  expect(await issuer.issue(fixture.request)).toEqual(fixture.response);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({
    to: 'issuer-one',
    service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
    revision: '1',
    operation: 'issue',
  });
  const request = calls[0];
  if (!request) throw new Error('issuer request missing');
  expect(JSON.parse(request.payload)).toEqual(fixture.request);
});
