import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  describeMissingNodeSockets,
  NodeSocketGrantsSchema,
  resolveNodeSocketPaths,
} from '../src/contract/node-sockets.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { nodeRouteOwnership } from '../src/node/route/plan.ts';
import { readNodeProfile } from '../src/node/settings/node-profile.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

const tempRoot = temporaryRoots();

const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

const packageRoot = path.resolve(import.meta.dir, '../..');

async function nodeRoot(): Promise<string> {
  const root = await tempRoot('devkit-profile-');
  return root;
}

async function writeOperatorProfile(
  targetRoot: string,
  sections: Record<string, unknown>,
): Promise<string> {
  const profileFile = path.join(targetRoot, 'etc/stitchdevkit/profile.json');
  await mkdir(path.dirname(profileFile), { recursive: true });
  await writeFile(
    profileFile,
    `${JSON.stringify(
      {
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'node-delta',
        environment: 'production',
        stateRoot: path.join(targetRoot, 'var/lib/stitchdevkit/apps'),
        ...sections,
      },
      null,
      2,
    )}\n`,
  );
  return profileFile;
}

/**
 * The node profile has two authors and only one of them was surviving.
 *
 * The installer owns identity and layout; the operator owns node policy — which
 * sockets this machine offers, what an ephemeral run may consume, which part of
 * the nginx tree is ours. Rebuilt from the flags of one command, every operator
 * section that command had no flag for was deleted, and only `nodeId` had ever
 * been rescued.
 *
 * Measured on a live node: a socket declaration erased by a surface upgrade,
 * the next release of the application that declared the capability refused
 * fail-closed, and the refusal read as *you never declared this* — so the
 * operator declared it again, and it happened a second time the same evening.
 */
describe('installing a surface preserves what the operator declared', () => {
  test('exposure addresses do not grant nginx write ownership', async () => {
    const targetRoot = await nodeRoot();
    const first = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      exposureAddresses: { tailnet: 'node-delta.tailnet.example' },
      buildBinary,
    });

    expect(first.profile.routes).toEqual({
      exposureAddresses: { tailnet: 'node-delta.tailnet.example' },
      credentialRoots: [],
    });
    expect(nodeRouteOwnership(first.profile)).toEqual({
      includeRoot: null,
      exposureAddresses: { tailnet: 'node-delta.tailnet.example' },
      credentialRoots: [],
    });

    const upgraded = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      buildBinary,
    });
    expect(upgraded.profile.routes).toEqual(first.profile.routes);
  }, 120_000);

  test('a declared node socket survives the upgrade', async () => {
    const targetRoot = await nodeRoot();
    await writeOperatorProfile(targetRoot, {
      sockets: { 'project-metrics': '/run/metrics-agent/project-metrics.sock' },
    });

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      environment: 'production',
      buildBinary,
    });

    expect(receipt.profile.sockets).toEqual({
      'project-metrics': '/run/metrics-agent/project-metrics.sock',
    });
    const written = await readHostAppsProfile({
      profileFile: path.join(targetRoot, 'etc/stitchdevkit/profile.json'),
    });
    expect(written.sockets).toEqual({
      'project-metrics': '/run/metrics-agent/project-metrics.sock',
    });
  }, 120_000);

  /**
   * Not one field at a time. The sections are carried forward structurally, so
   * a section added to the schema tomorrow survives without anybody having to
   * remember this file exists.
   */
  test('every operator section survives, not only the one that was reported', async () => {
    const targetRoot = await nodeRoot();
    const routes = {
      includeRoot: '/etc/nginx/stitchdevkit.d',
      exposureAddresses: { localhost: '127.0.0.1' },
      credentialRoots: ['/etc/letsencrypt/live'],
    };
    const directories = { 'telegram-bot-api-files': '/srv/bot-api-files' };
    await writeOperatorProfile(targetRoot, {
      sockets: { 'project-metrics': '/run/metrics-agent/project-metrics.sock' },
      directories,
      portQuarantineMs: 90_000,
      routes,
    });

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      buildBinary,
    });

    expect(receipt.profile.portQuarantineMs).toBe(90_000);
    expect(receipt.profile.routes).toEqual(routes);
    expect(receipt.profile.directories).toEqual(directories);
    expect(receipt.profile.sockets).toEqual({
      'project-metrics': '/run/metrics-agent/project-metrics.sock',
    });
  }, 120_000);

  /**
   * The `nodeWorkerCaller` section belonged to a capability that no longer exists. The install drops
   * it once, keeps the profile it found beside the new one, and every other section survives; a
   * reader of the old profile refuses the section by name instead of ignoring it.
   */
  test('the removed nodeWorkerCaller section is dropped once and a reader refuses it', async () => {
    const targetRoot = await nodeRoot();
    const directories = { 'telegram-bot-api-files': '/srv/bot-api-files' };
    const profileFile = await writeOperatorProfile(targetRoot, {
      directories,
      nodeWorkerCaller: { workerConfigFile: '/etc/base/worker.json', grants: [] },
    });
    const found = await readFile(profileFile, 'utf8');

    await expect(readHostAppsProfile({ profileFile })).rejects.toThrow(
      /nodeWorkerCaller was removed in 0\.239\.1/,
    );

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      buildBinary,
    });

    expect(receipt.profile.directories).toEqual(directories);
    expect(Object.hasOwn(receipt.profile, 'nodeWorkerCaller')).toBe(false);
    expect(await readFile(`${profileFile}.node-worker-caller`, 'utf8')).toBe(found);
    const installed = await readHostAppsProfile({ profileFile });
    expect(Object.hasOwn(installed, 'nodeWorkerCaller')).toBe(false);
    expect(installed.directories).toEqual(directories);
  }, 120_000);

  test('a profile with a mistake is refused by the place of the mistake, not as an internal error', async () => {
    const targetRoot = await nodeRoot();
    const profileFile = await writeOperatorProfile(targetRoot, {
      routes: { includeRoot: '/etc/nginx/routes' },
    });
    const refusal = await readHostAppsProfile({ profileFile }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toMatchObject({ code: 'node-profile-unreadable', status: 409 });
    expect(String(refusal)).toContain(profileFile);
    expect(String(refusal)).toContain('routes.exposureAddresses');
    await writeFile(profileFile, '{');
    await expect(readHostAppsProfile({ profileFile })).rejects.toThrow('it is not JSON');
  });

  /* An explicit flag still wins: preservation is a default, not a lock. */
  test('an explicitly passed section replaces the installed one', async () => {
    const targetRoot = await nodeRoot();
    await writeOperatorProfile(targetRoot, { portQuarantineMs: 90_000 });

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      portQuarantineMs: 15_000,
      buildBinary,
    });

    expect(receipt.profile.portQuarantineMs).toBe(15_000);
  }, 120_000);

  /**
   * The installer still owns what is its: the state root follows the target it
   * was installed into, whatever an older profile said.
   */
  test('installer-owned fields are not inherited from the installed profile', async () => {
    const targetRoot = await nodeRoot();
    const profileFile = await writeOperatorProfile(targetRoot, {});
    const stale = JSON.parse(await readFile(profileFile, 'utf8'));
    stale.stateRoot = '/var/lib/somewhere-else';
    await writeFile(profileFile, `${JSON.stringify(stale, null, 2)}\n`);

    const receipt = await installHostApps({
      packageRoot,
      targetRoot,
      nodeId: 'node-delta',
      buildBinary,
    });

    expect(receipt.profile.stateRoot).toBe(
      path.join(targetRoot, 'var/lib/stitchdevkit/apps'),
    );
  }, 120_000);
});

/**
 * A refusal may state what it observed, never what somebody did.
 *
 * `This node declares no socket for it` is a claim about the operator's action,
 * and the code cannot make it: an erased declaration and an absent one arrive
 * here identically. The difference between the two is an hour of searching and
 * one line of reading.
 */
describe('the missing-socket refusal says what it can see', () => {
  test('the verdict carries what the profile offers, so the message can say it', () => {
    /*
     * One capability exists today, so "missing this one while offering that
     * one" is not reachable from a real grants map yet — the verdict is where
     * the observation is made, and the message is checked against it directly.
     * A node that declares an empty map is reachable, and is the shape an
     * erased section leaves behind.
     */
    const resolution = resolveNodeSocketPaths({
      declared: ['project-metrics'],
      grants: {},
    });

    if (resolution.status !== 'missing') throw new Error('Expected a missing verdict');
    expect(resolution.offered).toEqual([]);
    const message = describeMissingNodeSockets(resolution.missing, ['some-other-socket']);
    expect(message).toContain('node-socket-capability-unavailable: project-metrics');
    expect(message).toContain('The profile does offer: some-other-socket');
    expect(message).not.toContain('This node declares no socket');
  });

  /* Nothing offered at all is the shape an erased section leaves behind. */
  test('an empty profile is named as a possible deletion rather than forgetfulness', () => {
    const message = describeMissingNodeSockets(['project-metrics'], []);

    expect(message).toContain('offers no sockets at all');
    expect(message).toContain('deleted the declaration');
  });
  /**
   * A node offers what it has.
   *
   * The grants map was exhaustive over the capability enum, so an empty
   * declaration was rejected outright and the day a second capability existed
   * every profile declaring only the first would have stopped parsing at once.
   * That is not a small failure here: installation reads the installed profile
   * to carry the operator's sections forward, and a profile it cannot parse is
   * one it rebuilds from scratch.
   */
  test('a node may declare some sockets, or none, without becoming unparseable', () => {
    expect(NodeSocketGrantsSchema.safeParse({}).success).toBe(true);
    expect(
      NodeSocketGrantsSchema.safeParse({ 'project-metrics': '/run/a.sock' }).success,
    ).toBe(true);
    expect(
      NodeSocketGrantsSchema.safeParse({ 'project-metrics': 'relative' }).success,
    ).toBe(false);
  });
});

/*
 * The layout of a node lay in `node-profile.json` before its settings. An installation or an update moves
 * it once, and what the owner said there afterwards stays through the next one.
 */
describe('an installation keeps where the applications of a node live', () => {
  test('a node that says nothing has the ordinary folders, and one with a file of its own keeps them as settings', async () => {
    const targetRoot = await nodeRoot();
    const directory = path.join(targetRoot, 'etc/stitchdevkit');
    const install = () =>
      installHostApps({ packageRoot, targetRoot, nodeId: 'node-delta', buildBinary });
    await install();
    expect(readNodeProfile(directory)).toEqual({ appsRoot: '/srv', envRoot: '/etc' });
    await writeFile(
      path.join(directory, 'node-profile.json'),
      JSON.stringify({
        schema: 'node-profile/v1',
        appsRoot: '/data/apps',
        envRoot: '/etc/apps',
      }),
    );
    for (const _ of ['moved', 'kept']) {
      await install();
      expect(readNodeProfile(directory)).toEqual({
        appsRoot: '/data/apps',
        envRoot: '/etc/apps',
      });
    }
  }, 180_000);
});
