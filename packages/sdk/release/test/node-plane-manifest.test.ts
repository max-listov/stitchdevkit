import { afterEach, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import {
  nodePlaneManifestDigest,
  nodePlaneManifestFile,
  publishNodePlaneManifest,
  readNodePlaneManifest,
} from '../src/node/read/plane-manifest.ts';
import { recordLifecycleDelivery } from '../src/node/release/lifecycle-publisher-state.ts';

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
});
const tempRoot = temporaryRoots();

/*
 * An absolute path outside the Linux layout, standing in for the application
 * support directory a macOS node uses. Assembled rather than written out because
 * the public-surface gate reads a literal home path as a private fact — which is
 * the right call, and the shape being tested here is "not the Linux literal",
 * not anyone's home.
 */
const FIXTURE_APPS_ROOT = ['', 'opt', 'fixture-node', 'apps'].join('/');

describe('node plane manifest', () => {
  test('publishes a clean manifest over a prior revision without carrying retired fields', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
    });
    await writeFile(
      nodePlaneManifestFile(stateRoot),
      `${JSON.stringify({
        schema: 'node-plane-manifest/v1',
        nodeId: 'node-alpha',
        revision: 9,
        engineVersion: '0.62.7',
        plane: {
          invocation: 'on-demand-multicall',
          managerRead: 'batched-rpc',
          residentDaemon: true,
        },
        residentRead: {
          schema: 'resident-node-read/v1',
          socket: '/run/stitchdevkit/node-read.sock',
          operations: [
            'host-apps-snapshot',
            'node-release-observation-read',
            'node-targets-read',
          ],
          transport: 'local-unix',
        },
        retiredField: { ignored: true },
        capabilities: ['host-apps-catalog', 'resident-node-read'],
        lifecycle: {
          delivery: 'cursor-read',
          topic: null,
          binding: { status: 'not-configured', adapter: null },
        },
        logFollow: {
          operation: 'node-release-log-follow',
          profile: 'release-log-follow',
          stableCursor: true,
        },
        publishedAt: '2026-08-27T10:00:00.000Z',
      })}\n`,
    );

    const upgraded = await publishNodePlaneManifest({
      stateRoot,
      nodeId: profile.nodeId,
      engineVersion: '0.62.9',
      profile,
      capabilities: ['host-apps-catalog', 'resident-node-read'],
      residentRead: true,
      now: () => new Date('2026-08-27T11:00:00.000Z'),
    });

    expect(upgraded.manifest.revision).toBe(10);
    /*
     * The set the reader now serves, in the order the schema requires. The
     * prior manifest above names three of them and still parses — an older
     * declaration is read, not orphaned, which is the half of the migration
     * that only shows up on a node that has not been rewritten yet.
     */
    expect(upgraded.manifest.residentRead?.operations).toEqual([
      'host-app-failure-read',
      'host-apps-snapshot',
      'node-databases-read',
      'node-execution-capability-read',
      'node-plane-read',
      'node-ports-read',
      'node-release-log-read',
      'node-release-observation-read',
      'node-release-receipt-read',
      'node-routes-read',
      'node-targets-read',
    ]);
    expect('retiredField' in upgraded.manifest).toBe(false);
  });

  /*
   * 0.313.0 retired `node-publications-read`, and the one-release reading window has closed: a
   * manifest advertising the retired operation is now rejected as corrupt alongside any other
   * unknown operation name.
   */
  test('a manifest advertising the retired node-publications-read operation is rejected as corrupt', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const written = (operations: string[]) =>
      writeFile(
        nodePlaneManifestFile(stateRoot),
        `${JSON.stringify({
          schema: 'node-plane-manifest/v1',
          nodeId: 'node-alpha',
          revision: 3,
          engineVersion: '0.312.1',
          plane: {
            invocation: 'on-demand-multicall',
            managerRead: 'batched-rpc',
            residentDaemon: true,
          },
          residentRead: {
            schema: 'resident-node-read/v1',
            socket: '/run/stitchdevkit/node-read.sock',
            operations,
            transport: 'local-unix',
          },
          capabilities: ['resident-node-read'],
          lifecycle: {
            delivery: 'cursor-read',
            topic: null,
            binding: { status: 'not-configured', adapter: null },
          },
          logFollow: {
            operation: 'node-release-log-follow',
            profile: 'release-log-follow',
            stableCursor: true,
          },
          publishedAt: '2026-12-11T20:00:00.000Z',
        })}\n`,
      );
    await written(['host-apps-snapshot', 'node-targets-read']);
    expect((await readNodePlaneManifest(stateRoot))?.residentRead?.operations).toEqual([
      'host-apps-snapshot',
      'node-targets-read',
    ]);
    await written(['host-apps-snapshot', 'node-publications-read', 'node-targets-read']);
    await expect(readNodePlaneManifest(stateRoot)).rejects.toThrow(
      'node-plane-manifest-corrupt',
    );
    await written(['host-apps-snapshot', 'node-invented-read']);
    await expect(readNodePlaneManifest(stateRoot)).rejects.toThrow(
      'node-plane-manifest-corrupt',
    );
  });

  test('publishes a monotonic digest-bound declaration separate from lifecycle state', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const socketPath = path.join(stateRoot, 'stitchwire.sock');
    servers.push(
      Bun.serve({
        unix: socketPath,
        fetch: () => new Response('not used'),
      }),
    );
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
      releaseLifecycleTopic: 'release.node-alpha.lifecycle',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath,
      },
    });
    const first = await publishNodePlaneManifest({
      stateRoot,
      nodeId: profile.nodeId,
      engineVersion: '0.60.0',
      profile,
      capabilities: ['systemd', 'host-apps-catalog', 'systemd'],
      now: () => new Date('2026-08-26T01:00:00.000Z'),
    });
    expect(first.manifest).toMatchObject({
      revision: 0,
      capabilities: ['host-apps-catalog', 'systemd'],
      plane: { residentDaemon: false },
      lifecycle: {
        delivery: 'episodic-topic',
        topic: 'release.node-alpha.lifecycle',
        binding: { status: 'available', adapter: 'stitchwire-events/v1' },
      },
    });
    expect(first.sha256).toBe(nodePlaneManifestDigest(first.manifest));
    const second = await publishNodePlaneManifest({
      stateRoot,
      nodeId: profile.nodeId,
      engineVersion: '0.60.1',
      profile,
      capabilities: first.manifest.capabilities,
      now: () => new Date('2026-08-26T01:01:00.000Z'),
    });
    expect(second.manifest.revision).toBe(1);
    expect(second.sha256).not.toBe(first.sha256);
    expect(await readNodePlaneManifest(stateRoot)).toEqual(second.manifest);

    await writeFile(nodePlaneManifestFile(stateRoot), '{broken\n');
    await expect(readNodePlaneManifest(stateRoot)).rejects.toThrow(
      'node-plane-manifest-corrupt',
    );
  });

  test('does not advertise episodic delivery when the declared adapter is unavailable', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
      releaseLifecycleTopic: 'release.node-alpha.lifecycle',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        socketPath: path.join(stateRoot, 'missing-stitchwire.sock'),
      },
    });
    const published = await publishNodePlaneManifest({
      stateRoot,
      nodeId: profile.nodeId,
      engineVersion: '0.62.3',
      profile,
      capabilities: [],
    });
    expect(published.manifest.lifecycle).toEqual({
      delivery: 'cursor-read',
      topic: 'release.node-alpha.lifecycle',
      binding: { status: 'unavailable', adapter: 'stitchwire-events/v1' },
    });
  });

  test('publishes the socket the reader actually listens on, and the doors beside it', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
    });
    const published = await publishNodePlaneManifest({
      stateRoot,
      nodeId: profile.nodeId,
      engineVersion: '0.62.3',
      profile,
      capabilities: ['resident-node-read'],
      residentRead: true,
      sockets: {
        residentRead: `${FIXTURE_APPS_ROOT}/run/resident-read.sock`,
        nodeObservation: `${FIXTURE_APPS_ROOT}/run/node-observation.sock`,
        runtimeOwner: `${FIXTURE_APPS_ROOT}/run/runtime-owner.sock`,
      },
    });
    /*
     * The old manifest named `/run/stitchdevkit/node-read.sock` for every node.
     * No installation listens there: the Linux unit passes `resident-read.sock`,
     * and on macOS `/run` does not exist, so a consumer following the manifest
     * got a refused connection or a missing directory.
     */
    expect(published.manifest.residentRead?.socket).toBe(
      `${FIXTURE_APPS_ROOT}/run/resident-read.sock`,
    );
    expect(published.manifest.residentRead?.observationSocket).toContain(
      'node-observation.sock',
    );
    expect(published.manifest.residentRead?.ownerSocket).toContain('runtime-owner.sock');
  });

  test('does not advertise a topic the broker has refused', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const socketPath = path.join(stateRoot, 'stitchwire.sock');
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
      releaseLifecycleTopic: 'release.node-alpha.lifecycle',
      releaseLifecycleTransport: { kind: 'stitchwire-events/v1', socketPath },
    });
    try {
      /* The socket is there, so only the last delivery can tell the difference. */
      const reachable = await publishNodePlaneManifest({
        stateRoot,
        nodeId: profile.nodeId,
        engineVersion: '0.62.3',
        profile,
        capabilities: [],
      });
      expect(reachable.manifest.lifecycle.delivery).toBe('episodic-topic');

      await recordLifecycleDelivery(stateRoot, {
        topic: 'release.node-alpha.lifecycle',
        status: 'refused',
        failure: 'denied',
        refusal: 'policy',
        detail: 'topic is not declared for local subscribe',
      });
      const refused = await publishNodePlaneManifest({
        stateRoot,
        nodeId: profile.nodeId,
        engineVersion: '0.62.3',
        profile,
        capabilities: [],
      });
      expect(refused.manifest.lifecycle).toEqual({
        delivery: 'cursor-read',
        topic: 'release.node-alpha.lifecycle',
        binding: {
          status: 'topic-refused',
          adapter: 'stitchwire-events/v1',
          refusal: 'denied: policy: topic is not declared for local subscribe',
        },
      });

      /* A later delivery that went through restores the advertised topic. */
      await recordLifecycleDelivery(stateRoot, {
        topic: 'release.node-alpha.lifecycle',
        status: 'delivered',
        failure: null,
        refusal: null,
        detail: null,
      });
      const healed = await publishNodePlaneManifest({
        stateRoot,
        nodeId: profile.nodeId,
        engineVersion: '0.62.3',
        profile,
        capabilities: [],
      });
      expect(healed.manifest.lifecycle.delivery).toBe('episodic-topic');

      /* A refusal recorded for another topic says nothing about this one. */
      await recordLifecycleDelivery(stateRoot, {
        topic: 'release.node-beta.lifecycle',
        status: 'refused',
        failure: 'denied',
        refusal: 'policy',
        detail: null,
      });
      const unrelated = await publishNodePlaneManifest({
        stateRoot,
        nodeId: profile.nodeId,
        engineVersion: '0.62.3',
        profile,
        capabilities: [],
      });
      expect(unrelated.manifest.lifecycle.delivery).toBe('episodic-topic');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('keeps an installed command profile readable without executing its fallback', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-');
    const profile = HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot,
      releaseLifecycleTopic: 'release.node-alpha.lifecycle',
      releaseLifecycleTransport: {
        kind: 'stitchwire-events/v1',
        executable: '/usr/local/bin/stitchwire',
        timeoutMs: 750,
      },
    });
    const published = await publishNodePlaneManifest({
      stateRoot,
      nodeId: profile.nodeId,
      engineVersion: '0.62.40',
      profile,
      capabilities: [],
    });
    expect(published.manifest.lifecycle).toEqual({
      delivery: 'cursor-read',
      topic: 'release.node-alpha.lifecycle',
      binding: { status: 'unavailable', adapter: 'stitchwire-events/v1' },
    });
  });
});

/*
 * A rename has readers, and both sides of one were found on the same day: the node
 * stopped receiving releases under its old name, and a consumer's state carried two
 * bands for one machine — the older stuck in `dead-until-external-wake` with
 * "nothing delivered in 15000ms", because nobody publishes into that name any more.
 * The consumer swept its ghost, which is cleaning up after a mechanism rather than a
 * mechanism. So the node states which names were its own.
 */
describe('a manifest that admits the node was called something else', () => {
  const profileFor = (stateRoot: string) =>
    HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-beta',
      environment: 'production',
      stateRoot,
    });

  test('previous names are declared newest first', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-names-');
    const { manifest } = await publishNodePlaneManifest({
      stateRoot,
      nodeId: 'node-beta',
      /* As the identity keeps them: oldest first. */
      previousNodeIds: ['node-alpha', 'node-gamma'],
      engineVersion: '0.127.0',
      profile: profileFor(stateRoot),
      capabilities: ['host-apps-catalog'],
      now: () => new Date('2026-09-22T05:00:00.000Z'),
    });
    expect(manifest.nodeId).toBe('node-beta');
    /* Newest first, so a reader checking "was this us recently" reads the top. */
    expect(manifest.previousNodeIds).toEqual(['node-gamma', 'node-alpha']);
  });

  test('a node that was never renamed does not carry the field at all', async () => {
    const stateRoot = await tempRoot('devkit-node-plane-names-');
    const { manifest } = await publishNodePlaneManifest({
      stateRoot,
      nodeId: 'node-beta',
      previousNodeIds: [],
      engineVersion: '0.127.0',
      profile: profileFor(stateRoot),
      capabilities: ['host-apps-catalog'],
      now: () => new Date('2026-09-22T05:00:00.000Z'),
    });
    /*
     * Absent rather than empty: an empty list would say renames were looked for and
     * none found, which is a different statement from saying nothing.
     */
    expect(manifest.previousNodeIds).toBeUndefined();
    expect(Object.keys(manifest)).not.toContain('previousNodeIds');
  });
});
