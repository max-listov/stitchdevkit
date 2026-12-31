import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import path from 'node:path';
import { createServiceIngress } from '@stitchwire/client/server';
import { writeFileExactMode } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  nodeObservationDeclaration,
  nodeObservationDeclarationFileIn,
  registerNodeObservationDeclaration,
} from '../src/node/observation/declaration.ts';
import {
  NODE_OBSERVATION_DESCRIPTOR,
  nodeObservationDescriptorFileIn,
} from '../src/node/observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_INGRESS_BYTES,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
  NODE_OBSERVATION_TIMEOUT_MS,
} from '../src/node/observation/policy.ts';
import {
  createDeclaredHttpServer,
  type DeclaredIngressOutcome,
} from '../src/node/resident/node-read-ingress.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

/* The service root this platform resolves for that node root — what the installer asks. */
const serviceRootOf = (targetRoot: string) =>
  hostAppsPlatformPaths({ targetRoot }).serviceRoot;

const tempRoot = temporaryRoots();

const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

async function temporaryRoot(): Promise<string> {
  /* The node's service sockets live under this root and must fit 103 bytes. */
  const root = await tempRoot.shortRoot('sd-');
  return root;
}

/** A wire configuration with sections this installer must not touch. */
async function wireConfiguration(root: string, services?: unknown): Promise<string> {
  const file = path.join(root, 'etc/wire/node.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileExactMode(
    file,
    `${JSON.stringify(
      {
        node: 'node-gamma',
        broker: 'unix:///run/wire/broker.sock',
        ...(services === undefined ? {} : { services }),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return file;
}

describe('a node that declares its own service', () => {
  test('derives the declaration from the policy the descriptor and ingress share', () => {
    const declaration = nodeObservationDeclaration({
      descriptorPath: '/usr/local/lib/stitchdevkit/services/x.descriptor.json',
      /*
       * Passed rather than defaulted, and that is the subject here as much as the
       * callers are: the socket used to be optional with a Linux literal behind it,
       * so any caller that forgot it published a door that exists on one platform.
       */
      socketPath: '/run/stitchdevkit/node-observation.sock',
      nodeId: 'reader-two',
      callers: ['reader-one', 'reader-two'],
    });
    expect(declaration).toEqual({
      binding: {
        service: 'stitchdevkit.node-observation',
        descriptorPath: '/usr/local/lib/stitchdevkit/services/x.descriptor.json',
        socketPath: '/run/stitchdevkit/node-observation.sock',
        endpointPath: '/v1/node-observation',
        maxInflight: 32,
        limits: { requestBytes: 65_536, responseBytes: 1_048_576, timeoutMs: 30_000 },
        streamLimits: { responseBytes: 268_435_456, lifetimeMs: 600_000 },
      },
      callers: [
        { caller: 'reader-one', scope: { kind: 'service-read' } },
        { caller: 'reader-two', scope: { kind: 'service-read' } },
      ],
    });
  });

  test('lets the node read itself without being named, once, and only under a wire name', () => {
    const callers = (nodeId: string, named: string[]) =>
      nodeObservationDeclaration({
        descriptorPath: '/services/x.descriptor.json',
        socketPath: '/run/stitchdevkit/node-observation.sock',
        nodeId,
        callers: named,
      }).callers?.map(({ caller }) => caller);
    expect(callers('node-gamma', ['reader-one'])).toEqual(['reader-one', 'node-gamma']);
    expect(callers('reader-one', ['reader-one'])).toEqual(['reader-one']);
    expect(callers('Node_Gamma', ['reader-one'])).toEqual(['reader-one']);
  });

  test('the service name is inside one namespace prefix', () => {
    expect(NODE_OBSERVATION_SERVICE.startsWith('stitchdevkit.')).toBe(true);
    expect(NODE_OBSERVATION_SERVICE.slice('stitchdevkit.'.length)).not.toContain('.');
  });

  test('lists the declaration in the wire configuration and carries the rest across', async () => {
    const root = await temporaryRoot();
    const file = await wireConfiguration(root, {
      bindings: [{ service: 'other.thing', socketPath: '/run/other.sock' }],
      grants: [{ caller: 'reader-one', service: 'other.thing' }],
    });
    const before = await stat(file);
    const result = await registerNodeObservationDeclaration({
      nodeConfigFile: file,
      declarationPath: '/usr/local/lib/stitchdevkit/services/declaration.json',
    });
    expect(result).toEqual({
      status: 'listed',
      descriptors: ['/usr/local/lib/stitchdevkit/services/declaration.json'],
    });
    const written = JSON.parse(await readFile(file, 'utf8'));
    expect(written).toEqual({
      node: 'node-gamma',
      broker: 'unix:///run/wire/broker.sock',
      services: {
        bindings: [{ service: 'other.thing', socketPath: '/run/other.sock' }],
        grants: [{ caller: 'reader-one', service: 'other.thing' }],
        descriptors: ['/usr/local/lib/stitchdevkit/services/declaration.json'],
      },
    });
    expect((await stat(file)).mode & 0o777).toBe(before.mode & 0o777);
  });

  test('keeps declarations another owner already listed', async () => {
    const root = await temporaryRoot();
    const file = await wireConfiguration(root, {
      descriptors: ['/opt/elsewhere/services/foreign.json'],
    });
    const result = await registerNodeObservationDeclaration({
      nodeConfigFile: file,
      declarationPath: '/usr/local/lib/stitchdevkit/services/declaration.json',
    });
    expect(result.descriptors).toEqual([
      '/opt/elsewhere/services/foreign.json',
      '/usr/local/lib/stitchdevkit/services/declaration.json',
    ]);
  });

  test('a second install lists nothing twice and rewrites nothing', async () => {
    const root = await temporaryRoot();
    const file = await wireConfiguration(root, {
      descriptors: ['/usr/local/lib/stitchdevkit/services/declaration.json'],
    });
    const before = await readFile(file, 'utf8');
    const result = await registerNodeObservationDeclaration({
      nodeConfigFile: file,
      declarationPath: '/usr/local/lib/stitchdevkit/services/declaration.json',
    });
    expect(result.status).toBe('already-listed');
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  test('writes through a symlinked configuration instead of replacing the link', async () => {
    const root = await temporaryRoot();
    const real = await wireConfiguration(root);
    const link = path.join(root, 'etc/wire/node-link.json');
    await symlink(real, link);
    await registerNodeObservationDeclaration({
      nodeConfigFile: link,
      declarationPath: '/usr/local/lib/stitchdevkit/services/declaration.json',
    });
    /* lstat, not stat: stat follows the link, so it answers false either way. */
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(real, 'utf8')).services.descriptors).toEqual([
      '/usr/local/lib/stitchdevkit/services/declaration.json',
    ]);
  });

  test('refuses loudly when the declared configuration cannot be read or parsed', async () => {
    const root = await temporaryRoot();
    await expect(
      registerNodeObservationDeclaration({
        nodeConfigFile: path.join(root, 'etc/wire/absent.json'),
        declarationPath: '/usr/local/lib/stitchdevkit/services/declaration.json',
      }),
    ).rejects.toThrow(/wire-node-configuration-unreadable.*absent\.json/s);
    const broken = path.join(root, 'etc/wire/broken.json');
    await mkdir(path.dirname(broken), { recursive: true });
    await writeFile(broken, '{ "node": ');
    await expect(
      registerNodeObservationDeclaration({
        nodeConfigFile: broken,
        declarationPath: '/usr/local/lib/stitchdevkit/services/declaration.json',
      }),
    ).rejects.toThrow(/wire-node-configuration-unparseable/);
  });

  test('a profile declares callers and an absolute configuration, or none at all', () => {
    const base: Record<string, unknown> = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-gamma',
      environment: 'production',
      stateRoot: '/var/lib/stitchdevkit/apps',
    };
    expect(HostAppsProfileSchema.parse(base).observationService).toBeUndefined();
    expect(
      HostAppsProfileSchema.parse({
        ...base,
        observationService: {
          nodeConfigFile: '/etc/wire/node.json',
          callers: ['reader'],
        },
      }).observationService,
    ).toEqual({ nodeConfigFile: '/etc/wire/node.json', callers: ['reader'] });
    expect(() =>
      HostAppsProfileSchema.parse({
        ...base,
        observationService: { nodeConfigFile: 'etc/wire/node.json', callers: ['reader'] },
      }),
    ).toThrow(/absolute/);
    expect(() =>
      HostAppsProfileSchema.parse({
        ...base,
        observationService: { nodeConfigFile: '/etc/wire/node.json', callers: [] },
      }),
    ).toThrow();
    expect(() =>
      HostAppsProfileSchema.parse({
        ...base,
        observationService: {
          nodeConfigFile: '/etc/wire/node.json',
          callers: ['Reader One'],
        },
      }),
    ).toThrow(/lowercase slug/);
  });

  test('the ingress accepts one name, now that the static binding is gone', async () => {
    let reached = 0;
    const door = createServiceIngress({
      descriptor: NODE_OBSERVATION_DESCRIPTOR,
      handler: () => {
        reached += 1;
        return new Response('{}');
      },
    });
    const envelope: Record<string, unknown> = {
      v: 1,
      id: crypto.randomUUID(),
      caller: 'reader',
      revision: NODE_OBSERVATION_REVISION,
      operation: 'node-targets-read',
      payload: '{}',
    };
    const post = (service: string) =>
      door(
        new Request('http://ingress.invalid/v1/node-observation', {
          method: 'POST',
          body: JSON.stringify({ ...envelope, service }),
        }),
      );
    expect((await post(NODE_OBSERVATION_SERVICE)).status).toBe(200);
    expect(reached).toBe(1);
    /*
     * The flat name is refused now. It was accepted while the wire owner still held a
     * static binding that produced it; that binding and its grants are gone from all
     * three nodes, so an envelope carrying it cannot arrive from anywhere the
     * transport routes. A refusal never reaches the owner.
     */
    expect((await post('devkit-node-observation')).status).toBe(400);
    expect((await post('stitchdevkit.other')).status).toBe(400);
    expect(reached).toBe(1);
  });

  test('a refused envelope is recorded, with the fields it cannot know left empty', async () => {
    const outcomes: DeclaredIngressOutcome[] = [];
    const root = await temporaryRoot();
    const socket = path.join(root, 'door.sock');
    const owner = createDeclaredHttpServer({
      ingress: {
        path: NODE_OBSERVATION_INGRESS_PATH,
        maxBytes: NODE_OBSERVATION_MAX_INGRESS_BYTES,
        timeoutMs: NODE_OBSERVATION_TIMEOUT_MS,
        descriptor: NODE_OBSERVATION_DESCRIPTOR,
        audit: (outcome) => {
          outcomes.push(outcome);
        },
      },
      ownerHandler: () => new Response('{}', { status: 200 }),
    });
    await new Promise<void>((resolve) => owner.server.listen(socket, resolve));
    const post = (body: string) =>
      new Promise<number>((resolve, reject) => {
        const client = request(
          { socketPath: socket, path: NODE_OBSERVATION_INGRESS_PATH, method: 'POST' },
          (response) => {
            response.resume();
            response.once('end', () => resolve(response.statusCode ?? 0));
          },
        );
        client.once('error', reject);
        client.end(body);
      });
    try {
      expect(await post(JSON.stringify({ v: 1, nonsense: true }))).toBe(400);
      expect(await post('x'.repeat(NODE_OBSERVATION_MAX_INGRESS_BYTES + 1))).toBe(413);
      const id = crypto.randomUUID();
      expect(
        await post(
          JSON.stringify({
            v: 1,
            id,
            caller: 'reader',
            service: NODE_OBSERVATION_SERVICE,
            revision: NODE_OBSERVATION_REVISION,
            operation: 'node-targets-read',
            payload: '{}',
          }),
        ),
      ).toBe(200);
    } finally {
      await owner.close();
    }
    expect(
      outcomes.map((record) => [
        record.httpStatus,
        record.refusal,
        record.caller,
        record.requestId,
      ]),
    ).toEqual([
      [400, 'malformed-envelope', null, null],
      [413, 'oversized', null, null],
      [200, null, 'reader', expect.any(String)],
    ]);
    /*
     * Why this exists at all: shipping revision 4 made this envelope refuse a live
     * consumer every few minutes, and the node's journal showed a clean history —
     * 2041 records, six non-200, the latest sixteen days old — because the refusal
     * returned before anything was written.
     */
  });

  test('installation publishes the declaration a profile asks for, and nothing otherwise', async () => {
    const targetRoot = await temporaryRoot();
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/profile.json');
    await mkdir(path.dirname(profileFile), { recursive: true });
    const withoutDeclaration = await installHostApps({
      platform: 'linux',
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'node-gamma',
      buildBinary,
    });
    expect(withoutDeclaration.observationDeclaration).toBeNull();

    const configFile = await wireConfiguration(targetRoot);
    await writeFile(
      profileFile,
      `${JSON.stringify(
        {
          ...withoutDeclaration.profile,
          observationService: {
            nodeConfigFile: '/etc/wire/node.json',
            callers: ['reader-one'],
          },
        },
        null,
        2,
      )}\n`,
    );
    const receipt = await installHostApps({
      platform: 'linux',
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'node-gamma',
      buildBinary,
    });
    const declarationPath = nodeObservationDeclarationFileIn(serviceRootOf(targetRoot));
    const body = await readFile(declarationPath, 'utf8');
    expect(JSON.parse(body)).toEqual(
      nodeObservationDeclaration({
        descriptorPath: nodeObservationDescriptorFileIn(serviceRootOf(targetRoot)),
        socketPath: path.join(targetRoot, 'run/stitchdevkit/wire/node-observation.sock'),
        nodeId: 'node-gamma',
        callers: ['reader-one'],
      }),
    );
    expect(receipt.observationDeclaration).toEqual({
      service: 'stitchdevkit.node-observation',
      path: declarationPath,
      sha256: createHash('sha256').update(body).digest('hex'),
      callers: 2,
      nodeConfigFile: configFile,
      listing: 'listed',
    });
    expect(JSON.parse(await readFile(configFile, 'utf8')).services.descriptors).toEqual([
      declarationPath,
    ]);
    /* The descriptor the declaration binds is the file the wire agent will read. */
    expect(
      JSON.parse(
        await readFile(
          nodeObservationDescriptorFileIn(serviceRootOf(targetRoot)),
          'utf8',
        ),
      ),
    ).toMatchObject({ service: 'stitchdevkit.node-observation' });
  });

  test('an unreadable configuration fails the installation rather than reporting success', async () => {
    const targetRoot = await temporaryRoot();
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/profile.json');
    await mkdir(path.dirname(profileFile), { recursive: true });
    const first = await installHostApps({
      platform: 'linux',
      packageRoot: path.resolve(import.meta.dir, '../..'),
      targetRoot,
      nodeId: 'node-gamma',
      buildBinary,
    });
    await writeFile(
      profileFile,
      `${JSON.stringify(
        {
          ...first.profile,
          observationService: {
            nodeConfigFile: '/etc/wire/never-written.json',
            callers: ['reader-one'],
          },
        },
        null,
        2,
      )}\n`,
    );
    await expect(
      installHostApps({
        platform: 'linux',
        packageRoot: path.resolve(import.meta.dir, '../..'),
        targetRoot,
        nodeId: 'node-gamma',
        buildBinary,
      }),
    ).rejects.toThrow(/wire-node-configuration-unreadable/);
  });
  test('the command publishes from the profile without waiting for a release', async () => {
    const targetRoot = await temporaryRoot();
    const profileFile = path.join(targetRoot, 'etc/stitchdevkit/profile.json');
    await mkdir(path.dirname(profileFile), { recursive: true });
    const configFile = await wireConfiguration(targetRoot);
    const profile = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-gamma',
      environment: 'production',
      stateRoot: path.join(targetRoot, 'var/lib/stitchdevkit/apps'),
    };
    await writeFile(profileFile, `${JSON.stringify(profile, null, 2)}\n`);

    /* A profile with no section is the third answer, not a failure. */
    const silent: string[] = [];
    await runNodeServiceDeclare({
      args: ['--format', 'json'],
      targetRoot,
      write: (value) => silent.push(value),
    });
    expect(JSON.parse(silent[0] ?? '{}')).toMatchObject({ status: 'not-declared' });

    await writeFile(
      profileFile,
      `${JSON.stringify(
        {
          ...profile,
          observationService: {
            nodeConfigFile: '/etc/wire/node.json',
            callers: ['reader-one'],
          },
        },
        null,
        2,
      )}\n`,
    );
    const checked: string[] = [];
    await runNodeServiceDeclare({
      args: ['--check', '--format', 'json'],
      targetRoot,
      write: (value) => checked.push(value),
    });
    expect(JSON.parse(checked[0] ?? '{}')).toMatchObject({
      status: 'would-publish',
      service: 'stitchdevkit.node-observation',
      callers: 2,
    });
    /* `--check` answers and writes nothing. */
    expect(JSON.parse(await readFile(configFile, 'utf8')).services).toBeUndefined();

    const published: string[] = [];
    await runNodeServiceDeclare({
      args: ['--format', 'json'],
      targetRoot,
      write: (value) => published.push(value),
    });
    expect(JSON.parse(published[0] ?? '{}')).toMatchObject({
      status: 'published',
      listing: 'listed',
      path: nodeObservationDeclarationFileIn(serviceRootOf(targetRoot)),
    });
    expect(JSON.parse(await readFile(configFile, 'utf8')).services.descriptors).toEqual([
      nodeObservationDeclarationFileIn(serviceRootOf(targetRoot)),
    ]);
    /* The descriptor lands with the declaration, so the pair is never half-written. */
    expect(
      JSON.parse(
        await readFile(
          nodeObservationDescriptorFileIn(serviceRootOf(targetRoot)),
          'utf8',
        ),
      ).service,
    ).toBe('stitchdevkit.node-observation');
  });
});
