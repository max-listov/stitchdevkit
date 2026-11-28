import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../src/index.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { runNodeServiceDeclare } from '../src/node/service/declare-cli.ts';
import { withdrawWireService } from '../src/node/service/wire-service.ts';
import type { WireServiceFence } from '../src/node/service/wire-service-fence.ts';
import { WireServiceDescriptorSchema } from '../src/node/service/wire-service-policy.ts';
import { runNodeServiceWithdraw } from '../src/node/service/withdraw-cli.ts';
import {
  declareArgs,
  descriptor,
  node,
  POLICY,
  run,
  SERVICE,
} from './fixtures/wire-service-node.ts';

type Node = Awaited<ReturnType<typeof node>>;
type Withdraw = (
  n: Node,
  socketPath: string,
  check: boolean,
) => Promise<{ status: string }>;

/*
 * A PM2 generation names its whole binding and calls the shared withdrawal; a systemd unit passes its
 * socket to the installed command. The same scenarios run against both, because a service taken back
 * by one owner and left by the other is the failure these tests exist to catch.
 */
const owners: Array<[string, Withdraw]> = [
  [
    'pm2 generation fence',
    async (n, socketPath, check) => {
      const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: n.root });
      const fence: WireServiceFence = {
        socketPath,
        endpointPath: '/v1/campaigns',
        descriptorSha256: canonicalDigest(
          WireServiceDescriptorSchema.parse(descriptor()),
        ),
      };
      return withdrawWireService({
        profile: await readHostAppsProfile({ profileFile: paths.profileFile }),
        paths,
        targetRoot: n.root,
        service: SERVICE,
        check,
        expectedBinding: fence,
      });
    },
  ],
  [
    'systemd unit socket fence',
    (n, socketPath, check) =>
      run(runNodeServiceWithdraw, n.root, [
        '--service',
        SERVICE,
        '--socket',
        socketPath,
        ...(check ? ['--check'] : []),
      ]),
  ],
];

describe.each(owners)('%s', (_name, withdraw) => {
  test('takes back its own service, answers a check without touching anything, and answers a second withdrawal as not published', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const declaration = path.join(n.paths.serviceRoot, `${SERVICE}.json`);
      const descriptorFile = path.join(n.paths.serviceRoot, `${SERVICE}.descriptor.json`);
      await run(runNodeServiceDeclare, n.root, declareArgs(n));
      const published = {
        declaration: await readFile(declaration, 'utf8'),
        wire: await readFile(n.wire, 'utf8'),
      };

      expect(await withdraw(n, n.socketPath, true)).toMatchObject({
        status: 'would-withdraw',
      });
      expect(await readFile(declaration, 'utf8')).toBe(published.declaration);
      expect(await readFile(n.wire, 'utf8')).toBe(published.wire);

      expect(await withdraw(n, n.socketPath, false)).toMatchObject({
        status: 'withdrawn',
      });
      expect(await Bun.file(declaration).exists()).toBe(false);
      expect(await Bun.file(descriptorFile).exists()).toBe(false);
      expect(JSON.parse(await readFile(n.wire, 'utf8')).services.descriptors).toEqual([
        '/another/service.json',
      ]);

      expect(await withdraw(n, n.socketPath, true)).toMatchObject({
        status: 'not-published',
      });
      expect(await withdraw(n, n.socketPath, false)).toMatchObject({
        status: 'not-published',
      });
    } finally {
      n.listener.stop(true);
    }
  });

  test('leaves a service that another owner has published untouched', async () => {
    const n = await node();
    try {
      await n.writeProfile(POLICY);
      const declaration = path.join(n.paths.serviceRoot, `${SERVICE}.json`);
      await run(runNodeServiceDeclare, n.root, declareArgs(n));
      const before = {
        declaration: await readFile(declaration, 'utf8'),
        wire: await readFile(n.wire, 'utf8'),
      };
      const foreign = path.join(n.socketDirectory, 'someone-else.sock');
      for (const check of [true, false])
        await expect(withdraw(n, foreign, check)).rejects.toThrow(
          `wire-service-binding-changed: ${SERVICE}`,
        );
      expect(await readFile(declaration, 'utf8')).toBe(before.declaration);
      expect(await readFile(n.wire, 'utf8')).toBe(before.wire);
    } finally {
      n.listener.stop(true);
    }
  });
});

test('a unit declares over its own earlier revision on the same socket, and never over another owner', async () => {
  const n = await node();
  try {
    await n.writeProfile(POLICY);
    const declaration = path.join(n.paths.serviceRoot, `${SERVICE}.json`);
    await run(runNodeServiceDeclare, n.root, declareArgs(n));
    const bytes = await readFile(declaration, 'utf8');
    expect(await run(runNodeServiceDeclare, n.root, declareArgs(n))).toMatchObject({
      status: 'published',
    });

    const other = path.join(n.socketDirectory, 'other.sock');
    const listener = Bun.listen({ unix: other, socket: { data() {} } });
    try {
      await expect(
        run(
          runNodeServiceDeclare,
          n.root,
          declareArgs(n).map((word) => (word === n.socketPath ? other : word)),
        ),
      ).rejects.toThrow(`wire-service-binding-changed: ${SERVICE}`);
      expect(await readFile(declaration, 'utf8')).toBe(bytes);
    } finally {
      listener.stop(true);
    }
  } finally {
    n.listener.stop(true);
  }
});
