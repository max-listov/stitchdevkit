import { expect, test } from 'bun:test';
import { mkdir, readFile, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ConsumerUpdateControllerSchema,
  ConsumerUpdateOwnerStatusSchema,
  fileSha256,
  type readConsumerUpdateOwnerStatus,
  writeFileExactMode,
} from 'stitchdevkit';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import {
  configureConsumerUpdateIssuer,
  consumerUpdateIssuerProfileFromOptions,
} from '../src/consumer-update/authority-configure.ts';
import { publishConsumerUpdateAuthorityDeclaration } from '../src/consumer-update/authority-declaration.ts';
import { consumerUpdateAuthorityDeclarationFileIn } from '../src/consumer-update/authority-descriptor.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_SERVICE,
  CONSUMER_UPDATE_AUTHORITY_SOCKET,
  CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT,
} from '../src/consumer-update/authority-policy.ts';
import { installedConsumerUpdateControllerFile } from '../src/consumer-update/controller-install.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema, readHostAppsProfile } from '../src/host-apps/profile.ts';
import { nodeObservationDeclarationFileIn } from '../src/node/observation/declaration.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import {
  NodeUpdateStatusSchema,
  readNodeUpdateStatus,
} from '../src/node/update/status.ts';
import { runtimeOwnerDeclarationFileIn } from '../src/runtime/owner/owner-declaration.ts';
import { consumerOwnerAdmissionFixture } from './consumer-owner-fixture.ts';

const tempRoot = temporaryRoots();
const PublishedServicePathSchema = z.object({
  binding: z.object({ service: z.string(), socketPath: z.string() }),
});
/*
 * The issuer socket is bound by the Wire agent, which a node cannot hand a short link, so its path
 * must fit Darwin's 103 bytes as written: under the per-user temporary directory it measured 142.
 */
async function temporary(prefix = 'cua-', directory?: string) {
  return directory === undefined
    ? tempRoot.shortRoot(prefix)
    : tempRoot.under(directory, prefix);
}
/* The tests name the layout they configure (Linux); a command that reads this host's layout asks for it. */
async function stagedProfile(root: string, platform: NodeJS.Platform = 'linux') {
  const paths = hostAppsPlatformPaths({ platform, targetRoot: root });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  const profile = HostAppsProfileSchema.parse({
    schema: 'host-apps-profile/v1',
    mode: 'pm2',
    nodeId: 'fixture-node',
    environment: 'development',
    stateRoot: paths.stateRoot,
    observableWorktreeRoots: ['/owned/tree'],
    pm2Command: '/owned/pm2',
    surfaceUpdateSource: { kind: 'local', root: '/owned/origin' },
  });
  await writeFileExactMode(paths.profileFile, `${JSON.stringify(profile)}\n`, {
    mode: 0o600,
  });
  const wire = path.join(root, 'etc/fixture-wire.json');
  await mkdir(path.dirname(wire), { recursive: true });
  await writeFileExactMode(
    wire,
    JSON.stringify({
      nodeId: 'fixture',
      untouched: { fixture: 7 },
      services: { descriptors: ['/another/service.json'] },
    }),
    { mode: 0o600 },
  );
  return { paths, profile, wire };
}

test('issuer configure preserves native profile and Wire config and publishes exact issue caller grants', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  const node = await stagedProfile(root);
  const result = await configureConsumerUpdateIssuer({
    issuer: fixture.profile,
    platform: 'linux',
    targetRoot: root,
  });
  expect(result.status).toBe('configured');
  const updated = await readHostAppsProfile({ profileFile: node.paths.profileFile });
  const { consumerUpdateIssuer, ...preserved } = updated;
  expect(preserved).toEqual(node.profile);
  expect(consumerUpdateIssuer).toEqual(fixture.profile);
  const file = consumerUpdateAuthorityDeclarationFileIn(node.paths.serviceRoot);
  const declaration = JSON.parse(await readFile(file, 'utf8'));
  expect(declaration.binding).toMatchObject({
    service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
    endpointPath: '/v1/consumer-update-authority',
    socketPath: node.paths.consumerUpdateAuthoritySocket,
  });
  expect(declaration.binding.socketPath).not.toBe(node.paths.nodeObservationSocket);
  expect(declaration.binding.socketPath).not.toBe(node.paths.runtimeOwnerSocket);
  expect(declaration.callers).toEqual([
    { caller: 'peer-one', scope: { kind: 'operation', operation: 'issue' } },
  ]);
  expect(JSON.parse(await readFile(node.wire, 'utf8'))).toEqual({
    nodeId: 'fixture',
    untouched: { fixture: 7 },
    services: { descriptors: ['/another/service.json', file] },
  });
  expect((await stat(node.paths.profileFile)).mode & 0o777).toBe(0o600);
  expect((await stat(node.wire)).mode & 0o777).toBe(0o600);
  expect(
    (await configureConsumerUpdateIssuer({ platform: 'linux', targetRoot: root })).status,
  ).toBe('declared');
});

test('issuer options require all declared machine fields and reject duplicate callers', () => {
  expect(consumerUpdateIssuerProfileFromOptions({})).toBeUndefined();
  expect(() => consumerUpdateIssuerProfileFromOptions({ callers: 'peer-one' })).toThrow();
  expect(() =>
    consumerUpdateIssuerProfileFromOptions({
      'private-key': '/key',
      'public-key': '/pub',
      'origin-root': '/origin',
      'wire-socket': '/wire.sock',
      'wire-node-config': '/wire.json',
      'state-root': '/issuer',
      callers: 'peer-one,peer-one',
    }),
  ).toThrow();
});

test('node-service-declare publishes the issuer without an observation service or broader grant', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  const node = await stagedProfile(root, process.platform);
  await writeFile(
    node.paths.profileFile,
    JSON.stringify({ ...node.profile, consumerUpdateIssuer: fixture.profile }),
  );
  const output: string[] = [];
  await runNodeServiceDeclare({
    targetRoot: root,
    args: ['--service', CONSUMER_UPDATE_AUTHORITY_SERVICE, '--check', '--format', 'json'],
    write: (value) => output.push(value),
  });
  expect(JSON.parse(output.join('')).status).toBe('would-publish');
  const file = consumerUpdateAuthorityDeclarationFileIn(node.paths.serviceRoot);
  expect(await Bun.file(file).exists()).toBeFalse();
  output.length = 0;
  await runNodeServiceDeclare({
    targetRoot: root,
    args: ['--service', CONSUMER_UPDATE_AUTHORITY_SERVICE, '--format', 'json'],
    write: (value) => output.push(value),
  });
  expect(JSON.parse(output.join('')).status).toBe('published');
  const declaration = JSON.parse(await readFile(file, 'utf8'));
  expect(declaration.binding.socketPath).toBe(node.paths.consumerUpdateAuthoritySocket);
  expect(declaration.callers).toEqual([
    { caller: 'peer-one', scope: { kind: 'operation', operation: 'issue' } },
  ]);
});

test('projected host installation emits a controller descriptor bound to installed executable bytes and preserves issuer', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  await mkdir(path.join(root, 'etc'), { recursive: true });
  await writeFileExactMode(path.join(root, 'etc/fixture-wire.json'), '{}', {
    mode: 0o600,
  });
  const receipt = await installHostApps({
    packageRoot: devkitPackageRoot,
    targetRoot: root,
    nodeId: 'fixture-node',
    consumerUpdateIssuer: fixture.profile,
    observationService: {
      nodeConfigFile: fixture.profile.wireNodeConfig,
      callers: ['peer-one'],
    },
    runtimeOwnerService: {
      nodeConfigFile: fixture.profile.wireNodeConfig,
      callers: [
        { caller: 'peer-one', scopes: ['runtime-read'], targets: ['fixture-app'] },
      ],
    },
    buildBinary: async (_source, destination) => {
      await writeFile(destination, 'projected executable fixture');
    },
  });
  const paths = hostAppsPlatformPaths({ targetRoot: root });
  const controllerFile = installedConsumerUpdateControllerFile(paths);
  const descriptor = ConsumerUpdateControllerSchema.parse(
    JSON.parse(await readFile(controllerFile, 'utf8')),
  );
  expect(descriptor.executable).toBe(
    await realpath(paths.nodeReleaseExecutables.devkit ?? '/missing'),
  );
  expect(descriptor.digest).toBe(await fileSha256(descriptor.executable));
  expect(descriptor.workerExecutable).toBe(await realpath(process.execPath));
  expect(descriptor.workerExecutableDigest).toBe(
    await fileSha256(descriptor.workerExecutable),
  );
  expect(receipt.consumerUpdateController?.descriptor).toEqual(descriptor);
  expect(receipt.consumerUpdateAuthorityDeclaration?.callers).toBe(1);
  expect(receipt.profile.consumerUpdateIssuer).toEqual(fixture.profile);
  expect(receipt.residentReadActivation?.status).toBe('projected');
  expect(receipt.nodePlane.manifest.residentRead).not.toHaveProperty(
    'consumerUpdateAuthoritySocket',
  );
  const declarations = await Promise.all(
    [
      nodeObservationDeclarationFileIn(paths.serviceRoot),
      runtimeOwnerDeclarationFileIn(paths.serviceRoot),
      consumerUpdateAuthorityDeclarationFileIn(paths.serviceRoot),
    ].map(async (file) =>
      PublishedServicePathSchema.parse(JSON.parse(await readFile(file, 'utf8'))),
    ),
  );
  const bindings = declarations.map((declaration) => declaration.binding);
  expect(new Set(bindings.map((binding) => binding.socketPath)).size).toBe(3);
  const duplicate = bindings.map((binding) =>
    binding.service === CONSUMER_UPDATE_AUTHORITY_SERVICE
      ? { ...binding, socketPath: paths.nodeObservationSocket }
      : binding,
  );
  expect(new Set(duplicate.map((binding) => binding.socketPath)).size).toBe(2);
  if (!receipt.readServiceUnit) throw new Error('Projected resident unit missing');
  const unit = await readFile(receipt.readServiceUnit, 'utf8');
  /* The resident's environment, in the unit this host's service manager reads. */
  const environment = (name: string, value: string) =>
    process.platform === 'darwin'
      ? `<key>${name}</key>\n      <string>${value}</string>`
      : `Environment="${name}=${value}"`;
  expect(unit).toContain(
    environment(
      CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT,
      paths.consumerUpdateAuthoritySocket,
    ),
  );
  expect(unit).toContain(environment(NODE_ROOT_ENVIRONMENT, root));
  expect((await stat(controllerFile)).mode & 0o777).toBe(0o600);
});

test('issuer paths are distinct on Linux, Darwin and scoped roots, with a standard Darwin socket inside the Wire byte limit', () => {
  const contexts: Parameters<typeof hostAppsPlatformPaths>[0][] = [
    { platform: 'linux', targetRoot: '/' },
    { platform: 'linux', targetRoot: '/tmp/cua' },
    { platform: 'darwin', homeDirectory: '/Users/fixture-user', targetRoot: '/' },
    { platform: 'darwin', homeDirectory: '/Users/fixture-user', targetRoot: '/tmp/cua' },
  ];
  for (const input of contexts) {
    const paths = hostAppsPlatformPaths(input);
    expect(paths.consumerUpdateAuthoritySocket).not.toBe(paths.nodeObservationSocket);
    expect(paths.consumerUpdateAuthoritySocket).not.toBe(paths.runtimeOwnerSocket);
    expect(paths.consumerUpdateAuthoritySocket).not.toBe(paths.residentReadSocket);
    expect(Buffer.byteLength(paths.consumerUpdateAuthoritySocket)).toBeLessThanOrEqual(
      103,
    );
  }
  expect(
    hostAppsPlatformPaths({ platform: 'linux', targetRoot: '/' })
      .consumerUpdateAuthoritySocket,
  ).toBe(CONSUMER_UPDATE_AUTHORITY_SOCKET);
  expect(
    hostAppsPlatformPaths({
      platform: 'darwin',
      homeDirectory: '/Users/fixture-user',
      targetRoot: '/',
    }).consumerUpdateAuthoritySocket,
  ).toBe(
    '/Users/fixture-user/Library/Application Support/StitchDevKit/apps/run/consumer-update.sock',
  );
  expect(() =>
    hostAppsPlatformPaths({
      platform: 'darwin',
      homeDirectory: `/Users/${'x'.repeat(104)}`,
      targetRoot: '/tmp/scoped',
    }),
  ).not.toThrow();
});

test('issuer publication refuses an overlong UTF-8 socket before descriptor, declaration or Wire config writes', async () => {
  const root = await temporary();
  const fixture = await consumerOwnerAdmissionFixture(root);
  const node = await stagedProfile(root);
  const wire = await readFile(node.wire, 'utf8');
  const socketPath = `/${'é'.repeat(60)}.sock`;
  expect(socketPath.length).toBeLessThan(103);
  expect(Buffer.byteLength(socketPath)).toBeGreaterThan(103);
  await expect(
    publishConsumerUpdateAuthorityDeclaration({
      profile: fixture.profile,
      serviceRoot: node.paths.serviceRoot,
      socketPath,
      targetRoot: root,
    }),
  ).rejects.toThrow(
    'consumer-update-authority-socket-too-long: 126 UTF-8 bytes; maximum 103',
  );
  expect(
    await Bun.file(
      consumerUpdateAuthorityDeclarationFileIn(node.paths.serviceRoot),
    ).exists(),
  ).toBeFalse();
  expect(
    await Bun.file(
      path.join(
        node.paths.serviceRoot,
        `${CONSUMER_UPDATE_AUTHORITY_SERVICE}.descriptor.json`,
      ),
    ).exists(),
  ).toBeFalse();
  expect(await readFile(node.wire, 'utf8')).toBe(wire);
});

test('Darwin issuer installation projects its separate socket without extending the prior native plane', async () => {
  const root = await temporary('c-', '/tmp');
  const fixture = await consumerOwnerAdmissionFixture(root);
  await mkdir(path.join(root, 'etc'), { recursive: true });
  await writeFileExactMode(path.join(root, 'etc/fixture-wire.json'), '{}', {
    mode: 0o600,
  });
  const receipt = await installHostApps({
    packageRoot: devkitPackageRoot,
    platform: 'darwin',
    homeDirectory: '/Users/fixture',
    targetRoot: root,
    nodeId: 'fixture-node',
    consumerUpdateIssuer: fixture.profile,
    buildBinary: async (_source, destination) => {
      await writeFile(destination, 'projected executable fixture');
    },
  });
  const paths = hostAppsPlatformPaths({
    platform: 'darwin',
    homeDirectory: '/Users/fixture',
    targetRoot: root,
  });
  const declaration = PublishedServicePathSchema.parse(
    JSON.parse(
      await readFile(consumerUpdateAuthorityDeclarationFileIn(paths.serviceRoot), 'utf8'),
    ),
  );
  expect(declaration.binding.socketPath).toBe(paths.consumerUpdateAuthoritySocket);
  expect(Buffer.byteLength(declaration.binding.socketPath)).toBeLessThanOrEqual(103);
  expect(receipt.nodePlane.manifest.residentRead).not.toHaveProperty(
    'consumerUpdateAuthoritySocket',
  );
  if (!receipt.readServiceUnit) throw new Error('Projected Darwin resident unit missing');
  const plist = await readFile(receipt.readServiceUnit, 'utf8');
  expect(plist).toContain(
    '<key>AssociatedBundleIdentifiers</key>\n    <array>\n      <string>com.stitchdevkit.agent</string>\n    </array>',
  );
  expect(plist).toContain(
    `<key>${CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT}</key>\n      <string>${paths.consumerUpdateAuthoritySocket}</string>`,
  );
  expect(plist).toContain(
    `<key>${NODE_ROOT_ENVIRONMENT}</key>\n      <string>${root}</string>`,
  );
  expect((await stat(receipt.readServiceUnit)).mode & 0o777).toBe(0o644);
});

test('fresh status proof is read each time; a historical status without consumerUpdates stays unsupported', async () => {
  const root = await temporary();
  await stagedProfile(root);
  let reads = 0;
  const contexts: Parameters<typeof readConsumerUpdateOwnerStatus>[0][] = [];
  const input = {
    platform: 'linux',
    targetRoot: root,
    consumerUpdates: async (context) => {
      reads++;
      contexts.push(context);
      return ConsumerUpdateOwnerStatusSchema.parse({
        schema: 'consumer-update-owner-status/v1',
        capturedAt: new Date().toISOString(),
        proofs: [],
        refusals: [],
      });
    },
  } satisfies Parameters<typeof readNodeUpdateStatus>[0];
  const first = await readNodeUpdateStatus(input);
  const second = await readNodeUpdateStatus(input);
  expect(reads).toBe(2);
  expect(
    contexts.every(
      (context) =>
        context?.stateRoot === path.join(root, 'var/lib/stitchdevkit/consumer-updates'),
    ),
  ).toBeTrue();
  expect(
    contexts.every((context) => context?.profileInput?.targetRoot === root),
  ).toBeTrue();
  expect(first.consumerUpdates?.schema).toBe('consumer-update-owner-status/v1');
  const { consumerUpdates: _proof, ...historical } = second;
  expect(NodeUpdateStatusSchema.parse(historical).consumerUpdates).toBeUndefined();
});

test('isolated status ignores an unrelated owner state and refuses malformed leases in its own fixed state', async () => {
  const root = await temporary();
  await stagedProfile(root);
  const lease = `${crypto.randomUUID()}.lease.json`;
  const unrelated = path.join(root, 'another-machine/consumer-updates');
  await mkdir(unrelated, { recursive: true });
  await writeFile(path.join(unrelated, lease), '{}');
  const input = { platform: 'linux', targetRoot: root } satisfies Parameters<
    typeof readNodeUpdateStatus
  >[0];
  expect((await readNodeUpdateStatus(input)).consumerUpdates?.proofs).toEqual([]);
  const ownerRoot = path.join(root, 'var/lib/stitchdevkit/consumer-updates');
  await mkdir(ownerRoot, { recursive: true });
  await writeFile(path.join(ownerRoot, lease), '{}');
  await expect(readNodeUpdateStatus(input)).rejects.toThrow('schema');
});

test('status cancellation reaches native verification and never becomes a partial owner proof', async () => {
  const root = await temporary();
  const { paths } = await stagedProfile(root);
  await mkdir(paths.libraryRoot, { recursive: true });
  await symlink('0.196.0', path.join(paths.libraryRoot, 'current'));
  const controller = new AbortController();
  let ownerReads = 0;
  await expect(
    readNodeUpdateStatus({
      platform: 'linux',
      targetRoot: root,
      signal: controller.signal,
      verify: async (input) => {
        expect(input.signal).toBe(controller.signal);
        controller.abort(new Error('cancelled-native-verification'));
        throw controller.signal.reason;
      },
      consumerUpdates: async () => {
        ownerReads++;
        throw new Error('cancelled read reached owner proof');
      },
    }),
  ).rejects.toThrow('cancelled-native-verification');
  expect(ownerReads).toBe(0);
});
