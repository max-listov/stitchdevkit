import { expect, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { canonicalDigest } from '../../src/index.ts';
import {
  assertReleaseProcessBindingEnvironment,
  getReleaseProcessBindingEnvironment,
} from '../src/contract/environment.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { APPLICATION_ACTIVATION_CONTEXT_ENV } from '../src/managed-application/application-activation-context.ts';
import { waitForWireSocket } from '../src/node/service/socket-state.ts';
import { assertWireServiceFence } from '../src/node/service/wire-service-fence.ts';
import {
  generationWireServices,
  prepareWireServiceSocket,
  resolveGenerationWireServices,
} from '../src/node/service/wire-service-generation.ts';
import { wireServiceSocketPath } from '../src/node/service/wire-service-socket.ts';
import {
  captureGenerationEnvironment,
  createRuntimeGeneration,
  generationEnvironment,
} from '../src/runtime/generation.ts';
import { createWireStand, WIRE } from './fixtures/pm2-wire-stand.ts';

test('one socket identity survives extra binding fields, native capture and historical environment', async () => {
  const f = await createWireStand();
  const a = await f.candidate('a'.repeat(40));
  const [wire] = await generationWireServices(a.context, 'fixture-api', a.binding);
  if (!wire || !a.binding.runtimeGeneration) throw new Error('Missing fixture binding');
  const binding = {
    ...a.context,
    issuedPorts: { UNUSED: '1' },
    issuedDatabase: { UNUSED: 'value' },
  };
  const environment = getReleaseProcessBindingEnvironment(
    f.project,
    'fixture-api',
    binding,
  );
  expect(environment[WIRE.socketEnvironment]).toBe(wire.socketPath);
  expect(
    assertReleaseProcessBindingEnvironment(
      f.project,
      'fixture-api',
      binding,
      environment,
    ),
  ).toEqual(environment);
  expect(
    captureGenerationEnvironment(a.context, a.binding.runtimeGeneration, environment),
  ).toEqual(environment);
  expect(
    generationEnvironment(a.context, 'fixture-api', {
      ...a.binding,
      releaseEnvironment: environment,
    }),
  ).toEqual(environment);
  const old = defineReleaseProject({
    ...f.project,
    processes: f.project.processes.map(({ wireServices, ...process }) => process),
  });
  const generation = createRuntimeGeneration(
    { ...a.context, project: old },
    'fixture-api',
  );
  expect(Object.hasOwn(generation.process, 'wireServices')).toBeFalse();
  const { digest, ...content } = generation;
  expect(canonicalDigest(content)).toBe(digest);
});

test('Wire declarations refuse environment collisions, duplicate owners and mutable descriptors', async () => {
  const f = await createWireStand();
  const declaration = f.project.processes[0];
  if (!declaration) throw new Error('Process missing');
  for (const socketEnvironment of [
    'DEVKIT_RELEASE_SHA',
    APPLICATION_ACTIVATION_CONTEXT_ENV,
    'RUNTIME_DATA_ROOT',
    'PATH',
    'PM2_HOME',
  ])
    expect(() =>
      defineReleaseProject({
        ...f.project,
        processes: [{ ...declaration, wireServices: [{ ...WIRE, socketEnvironment }] }],
      }),
    ).toThrow();
  expect(() =>
    defineReleaseProject({
      ...f.project,
      processes: [declaration, { ...declaration, name: 'other' }],
    }),
  ).toThrow('more than one process owner');
  expect(() =>
    defineReleaseProject({
      ...f.project,
      processes: [{ ...declaration, runtimeStatePaths: [WIRE.descriptor] }],
    }),
  ).toThrow('immutable output');
  for (const descriptor of ['wire/./descriptor.json', 'wire//descriptor.json'])
    expect(() =>
      defineReleaseProject({
        ...f.project,
        processes: [{ ...declaration, wireServices: [{ ...WIRE, descriptor }] }],
      }),
    ).toThrow('canonical relative path');
  const a = await f.candidate('a'.repeat(40));
  const malicious = createRuntimeGeneration(
    {
      ...a.context,
      project: {
        ...f.project,
        processes: [{ ...declaration, runtimeStatePaths: [WIRE.descriptor] }],
      },
    },
    'fixture-api',
  );
  await expect(
    resolveGenerationWireServices(
      malicious,
      { ...a.binding, runtimeGeneration: malicious },
      a.context.stateRoot,
    ),
  ).rejects.toThrow();
});

test('unsafe candidate leaves and too-long paths refuse before a process can be stopped', async () => {
  const f = await createWireStand();
  const a = await f.candidate('a'.repeat(40));
  const [wire] = await generationWireServices(a.context, 'fixture-api', a.binding);
  if (!wire) throw new Error('Binding missing');
  await prepareWireServiceSocket(wire);
  await writeFile(wire.socketPath, 'not a socket');
  await chmod(wire.socketPath, 0o600);
  await expect(prepareWireServiceSocket(wire)).rejects.toThrow(
    'wire-service-socket-not-private',
  );
  await rm(wire.socketPath);
  await symlink(wire.descriptorFile, wire.socketPath);
  await expect(prepareWireServiceSocket(wire)).rejects.toThrow(
    'wire-service-socket-not-private',
  );
  await rm(wire.socketPath);
  await expect(waitForWireSocket(wire.socketPath, 0)).rejects.toThrow(
    'wire-service-socket-timeout',
  );
  expect(() =>
    wireServiceSocketPath({
      sha: a.context.sha,
      stateRoot: path.join(a.context.stateRoot, 'x'.repeat(103)),
      process: 'fixture-api',
      service: WIRE,
    }),
  ).toThrow(/wire-service-socket-path-too-long.*shorter state root/);
});

test('canonical publication fences are serialized and existence is distinct from CAS absence', async () => {
  const f = await createWireStand();
  const a = await f.candidate('a'.repeat(40));
  const b = await f.candidate('b'.repeat(40), '2');
  const [wa] = await generationWireServices(a.context, 'fixture-api', a.binding);
  const [wb] = await generationWireServices(b.context, 'fixture-api', b.binding);
  if (!wa || !wb) throw new Error('Binding missing');
  const servers = [];
  try {
    for (const binding of [wa, wb]) {
      await prepareWireServiceSocket(binding);
      const server = createServer((connection) => connection.end());
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(binding.socketPath, resolve);
      });
      await chmod(binding.socketPath, 0o600);
    }
    await f.driver.publish(wa, [wa.fence]);
    const race = await Promise.allSettled([
      f.driver.publish(wb, [wa.fence, wb.fence]),
      f.driver.withdraw(wa),
    ]);
    expect(race[0]?.status).toBe('fulfilled');
    expect(await f.readDeclaration()).toContain(wb.socketPath);
    const bytes = await f.readDeclaration();
    await expect(f.driver.withdraw(wa)).rejects.toThrow('wire-service-binding-changed');
    expect(await f.readDeclaration()).toBe(bytes);
    const declarationPath = path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`);
    const descriptorPath = path.join(
      f.owned.paths.serviceRoot,
      `${WIRE.id}.descriptor.json`,
    );
    await rm(declarationPath);
    await rm(descriptorPath);
    await assertWireServiceFence({
      service: WIRE.id,
      declarationPath,
      descriptorPath,
      allowed: [wb.fence],
    });
    await expect(
      assertWireServiceFence({
        service: WIRE.id,
        declarationPath,
        descriptorPath,
        allowed: [wb.fence],
        requirePresent: true,
      }),
    ).rejects.toThrow('wire-service-declaration-absent');
    await writeFile(path.join(f.owned.paths.serviceRoot, 'rogue.json'), bytes);
    expect(
      await readFile(path.join(f.owned.paths.serviceRoot, 'rogue.json'), 'utf8'),
    ).toBe(bytes);
  } finally {
    await Promise.all(
      servers.map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  }
});

test('present null declarations and orphan descriptors never authorize publication or withdrawal', async () => {
  const f = await createWireStand();
  const candidate = await f.candidate('a'.repeat(40));
  const [binding] = await generationWireServices(
    candidate.context,
    'fixture-api',
    candidate.binding,
  );
  if (!binding) throw new Error('Binding missing');
  await mkdir(f.owned.paths.serviceRoot, { recursive: true });
  await prepareWireServiceSocket(binding);
  const server = createServer((connection) => connection.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(binding.socketPath, resolve);
  });
  await chmod(binding.socketPath, 0o600);
  const declaration = path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`);
  const descriptor = path.join(f.owned.paths.serviceRoot, `${WIRE.id}.descriptor.json`);
  const config = path.join(f.owned.targetRoot, 'etc/wire.json');
  const before = await readFile(config, 'utf8');
  try {
    for (const file of [declaration, descriptor]) {
      await writeFile(file, 'null\n');
      await expect(f.driver.check(binding, [binding.fence])).rejects.toThrow(
        'expected object',
      );
      await expect(f.driver.publish(binding, [binding.fence])).rejects.toThrow(
        'expected object',
      );
      await expect(f.driver.withdraw(binding)).rejects.toThrow('expected object');
      expect(await readFile(file, 'utf8')).toBe('null\n');
      expect(await readFile(config, 'utf8')).toBe(before);
      await rm(file);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
