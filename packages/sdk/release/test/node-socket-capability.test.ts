import { afterEach, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { NodeSocketCapability } from '../src/contract/node-sockets.ts';
import { withResolvedNodeSocketGrants } from '../src/engine/node-sockets.ts';
import { createRevisionBoundSystemdUnits } from '../src/supervisor/systemd-boot-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { resolveNodeSocketGrants } from './fixtures/node-socket-grants.ts';
import { createReleaseFixture } from './project-fixture.ts';

const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
});
const tempRoot = temporaryRoots();

async function listeningSocket(): Promise<string> {
  const root = await tempRoot('devkit-node-socket-');
  const target = path.join(root, 'project-metrics.sock');
  const server = net.createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(target, resolve));
  return target;
}

async function nodeProfile(sockets: Record<string, string> | null): Promise<string> {
  const root = await tempRoot('devkit-node-profile-');
  const target = path.join(root, 'apps-profile.json');
  await writeFile(
    target,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: 'production',
      stateRoot: path.join(root, 'state'),
      ...(sockets ? { sockets } : {}),
    })}\n`,
  );
  return target;
}

async function projectWith(nodeSockets: NodeSocketCapability[]) {
  const fixture = await createReleaseFixture();
  const project = boundReleaseProject({
    ...fixture.project,
    /* Merged streams: the signal lives in the field that names the file. */
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-api': {
          unit: 'fixture-api.service',
          boot: {
            launcher: '/usr/bin/bun',
            user: 'fixture',
            group: 'fixture',
            nodeSockets,
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    runtimeManifest: {
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          kind: 'systemd',
          id: 'api',
          unit: 'fixture-api.service',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          operator: { app: 'fixture', process: 'api', log: { kind: 'journal' } },
        },
      ],
    },
  });
  return { fixture, project };
}

/**
 * A managed unit is sandboxed, and the sandbox is right.
 *
 * `ProtectSystem=strict` with the state root as the only writable path is what
 * exposed a live application writing its database into an immutable release.
 * AF_UNIX connect uses the socket's DAC permissions, even on a read-only mount.
 * The node resolves declared capabilities and records their paths in the runtime
 * manifest; a unit must not mount the producer's replaceable socket inode.
 */
describe('a managed application reaches only the node sockets it declared', () => {
  test('a declared capability is retained without mounting its socket inode', async () => {
    const socket = await listeningSocket();
    const profileFile = await nodeProfile({ 'project-metrics': socket });
    const { fixture, project } = await projectWith(['project-metrics']);

    const resolved = await withResolvedNodeSocketGrants(project, profileFile);
    expect(resolved.nodeSocketGrants).toEqual({ 'project-metrics': socket });

    const unit = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: resolved,
      releaseSha: fixture.sha,
    })[0];
    if (!unit) throw new Error('Managed unit was not rendered');

    expect(unit.contents).not.toContain(`ReadWritePaths=${socket}`);
    /* The state root remains writable without a dependency on the producer inode. */
    expect(unit.contents).toContain(`ReadWritePaths=${fixture.runtimeRoot}/state`);
    expect(unit.contents).toContain('ProtectSystem=strict');
    expect(unit.nodeSockets).toEqual([socket]);
  });

  test('the artifact records a granted capability and an undeclared one stays absent', async () => {
    const socket = await listeningSocket();
    const profileFile = await nodeProfile({ 'project-metrics': socket });
    const granted = await projectWith(['project-metrics']);
    const plain = await projectWith([]);

    const withGrant = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: await withResolvedNodeSocketGrants(granted.project, profileFile),
      releaseSha: granted.fixture.sha,
    })[0];
    const without = createRevisionBoundSystemdUnits({
      issuedPorts: undefined,
      project: plain.project,
      releaseSha: plain.fixture.sha,
    })[0];

    expect(withGrant?.nodeSockets).toEqual([socket]);
    expect(without?.contents).not.toContain('project-metrics.sock');
    expect(without?.nodeSockets).toEqual([]);
  });

  /* Declaring nothing reads no profile: a machine that is not a node is unaffected. */
  test('an application that declares no capability resolves nothing', async () => {
    const { project } = await projectWith([]);

    expect(await resolveNodeSocketGrants({ project })).toBeUndefined();
  });

  test('a node profile that is not there and one that cannot be read are told apart, and the second keeps its cause', async () => {
    const root = await tempRoot('devkit-node-socket-profile-');
    const { project } = await projectWith(['project-metrics']);

    await expect(
      resolveNodeSocketGrants({ project, profileFile: path.join(root, 'none.json') }),
    ).rejects.toThrow('this machine has no node profile');

    /* A directory where the profile belongs: the read fails with EISDIR, which is not absence. */
    const unreadable = await resolveNodeSocketGrants({ project, profileFile: root }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(unreadable).toBeInstanceOf(Error);
    expect(unreadable).toMatchObject({
      message: expect.stringContaining('its node profile cannot be read'),
      cause: { code: 'EISDIR' },
    });

    const damaged = path.join(root, 'damaged.json');
    await writeFile(damaged, '{not json');
    await expect(
      resolveNodeSocketGrants({ project, profileFile: damaged }),
    ).rejects.toThrow('its node profile cannot be read');
  });

  test('a capability this node does not offer is refused by name', async () => {
    const profileFile = await nodeProfile(null);
    const { project } = await projectWith(['project-metrics']);

    await expect(resolveNodeSocketGrants({ project, profileFile })).rejects.toThrow(
      'node-socket-capability-unavailable: project-metrics',
    );
  });

  /**
   * The one that matters most: a socket the node names and does not have.
   * Inside the sandbox that is a silent `connect()` failure, and it arrives
   * hours later in the wrong repository as somebody else's bug.
   */
  test('a declared socket that is not on the host is refused before the release', async () => {
    const root = await tempRoot('devkit-node-socket-');
    const profileFile = await nodeProfile({
      'project-metrics': path.join(root, 'absent.sock'),
    });
    const { project } = await projectWith(['project-metrics']);

    await expect(resolveNodeSocketGrants({ project, profileFile })).rejects.toThrow(
      'node-socket-absent: project-metrics',
    );
  });

  /* A regular file at the declared path is not a socket, and is not accepted. */
  test('a path that is not a socket is refused', async () => {
    const root = await tempRoot('devkit-node-socket-');
    const impostor = path.join(root, 'project-metrics.sock');
    await writeFile(impostor, '');
    const profileFile = await nodeProfile({ 'project-metrics': impostor });
    const { project } = await projectWith(['project-metrics']);

    await expect(resolveNodeSocketGrants({ project, profileFile })).rejects.toThrow(
      'node-socket-absent',
    );
  });

  /**
   * Rendering a project nobody resolved refuses, and says whose fault it is.
   *
   * This used to raise `node-socket-capability-unavailable` — the message that
   * says the node offers no such socket. It sent a consumer to prove that the
   * profile granted the capability and that the socket existed, which it did:
   * the release path had simply not resolved the grants on that leg. Two
   * failures with two fixes are two messages.
   */
  test('a project whose grants were never resolved names the release, not the node', async () => {
    const { fixture, project } = await projectWith(['project-metrics']);

    expect(() =>
      createRevisionBoundSystemdUnits({
        issuedPorts: undefined,
        project,
        releaseSha: fixture.sha,
      }),
    ).toThrow('node-socket-grants-unresolved: project-metrics');
  });

  /* Nothing declared, nothing resolved: the project comes back as it went in. */
  test('a project that declares no capability is returned unchanged', async () => {
    const { project } = await projectWith([]);
    const profileFile = await nodeProfile({ 'project-metrics': '/dev/null' });

    expect(await withResolvedNodeSocketGrants(project, profileFile)).toBe(project);
  });
});
