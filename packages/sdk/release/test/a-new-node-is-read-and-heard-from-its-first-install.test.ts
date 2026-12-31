import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { installHostApps } from '../src/host-apps/install.ts';
import { runHostAppsInstallCli } from '../src/host-apps/install-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { readHostAppsProfile } from '../src/host-apps/profile.ts';
import { nodeObservationDeclarationFileIn } from '../src/node/observation/declaration.ts';
import { cachedBuildBinary } from './fixtures/compiled-binary.ts';

/*
 * The readers of a node and the topic of its releases were typed into the profile of each machine. A server
 * installed later had neither, and a release on it was seen by nobody.
 */

const tempRoot = temporaryRoots();
const buildBinary = cachedBuildBinary({
  sourceRoot: path.resolve(import.meta.dir, '../src'),
});

const declaration = (callers: string[], topic = 'release.{nodeId}.lifecycle') => ({
  schema: 'node-observation-install/v1',
  observationService: { nodeConfigFile: '/etc/wire/node.json', callers },
  releaseLifecycle: {
    topic,
    transport: { kind: 'stitchwire-events/v1', socketPath: '/run/wire/agent.sock' },
  },
});

async function node(nodeId: string) {
  const targetRoot = await tempRoot.shortRoot('no-');
  const wire = path.join(targetRoot, 'etc/wire/node.json');
  await mkdir(path.dirname(wire), { recursive: true });
  await writeFile(wire, '{}\n', { mode: 0o600 });
  const install = async (declared?: unknown) => {
    const file = path.join(targetRoot, 'observation.json');
    await writeFile(file, JSON.stringify(declared ?? null));
    await runHostAppsInstallCli({
      args: [
        ...['--target-root', targetRoot, '--node-id', nodeId],
        ...(declared === undefined ? [] : ['--node-observation-declaration', file]),
      ],
      uid: 0,
      platform: 'linux',
      install: (options) =>
        installHostApps({
          ...options,
          packageRoot: path.resolve(import.meta.dir, '../..'),
          buildBinary,
        }),
      write: () => undefined,
    });
    const { observationService, releaseLifecycleTopic, releaseLifecycleTransport } =
      await readHostAppsProfile({
        profileFile: path.join(targetRoot, 'etc/stitchdevkit/profile.json'),
      });
    return { observationService, releaseLifecycleTopic, releaseLifecycleTransport };
  };
  const published = async (): Promise<string[]> => {
    const { serviceRoot } = hostAppsPlatformPaths({ targetRoot });
    const file = nodeObservationDeclarationFileIn(serviceRoot);
    const { callers } = JSON.parse(await readFile(file, 'utf8'));
    return callers.map(({ caller }: { caller: string }) => caller);
  };
  return { install, published };
}

test('one file gives every node its readers and a topic of its own, and an update keeps them', async () => {
  const topics: (string | undefined)[] = [];
  for (const nodeId of ['node-alpha', 'node-beta']) {
    const { install, published } = await node(nodeId);
    const first = await install(declaration(['reader-one', 'reader-two']));
    expect(first.observationService?.callers).toEqual(['reader-one', 'reader-two']);
    expect(first.releaseLifecycleTransport).toMatchObject({
      socketPath: '/run/wire/agent.sock',
    });
    expect(await published()).toEqual(['reader-one', 'reader-two', nodeId]);
    /* The next version is installed without the file, as an update does. */
    expect(await install()).toEqual(first);
    topics.push(first.releaseLifecycleTopic);
  }
  expect(topics).toEqual(['release.node-alpha.lifecycle', 'release.node-beta.lifecycle']);
}, 240_000);

test('a file that would announce two nodes under one name, or has one half, is refused before the install', async () => {
  const { releaseLifecycle: _absent, ...half } = declaration(['reader-one']);
  const refused = [
    declaration(['reader-one'], 'release.node-alpha.lifecycle'),
    declaration(['reader-one'], 'Release {nodeId}'),
    declaration([]),
    half,
  ];
  for (const declared of refused) {
    const root = await tempRoot('observation-refused-');
    const file = path.join(root, 'observation.json');
    await writeFile(file, JSON.stringify(declared));
    let installed = false;
    await expect(
      runHostAppsInstallCli({
        args: ['--node-id', 'node-alpha', '--node-observation-declaration', file],
        uid: 0,
        platform: 'linux',
        install: async () => {
          installed = true;
          throw new Error('must not install on a refused declaration');
        },
        write: () => undefined,
      }),
    ).rejects.toThrow();
    expect(installed).toBe(false);
  }
});
