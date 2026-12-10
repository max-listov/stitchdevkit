import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode, writeFileExactMode } from 'stitchdevkit';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../../src/host-apps/paths.ts';
import { HostAppsProfileSchema } from '../../src/host-apps/profile.ts';
import type { runNodeServiceDeclare } from '../../src/node/service/declare-cli.ts';
import type { WireServiceDescriptor } from '../../src/node/service/wire-service-policy.ts';
import type { runNodeServiceWithdraw } from '../../src/node/service/withdraw-cli.ts';

const tempRoot = temporaryRoots();

export const SERVICE = 'fixture-app.campaigns';

export const limits = (requestBytes: number) => ({
  requestBytes,
  responseBytes: 4096,
  timeoutMs: 5_000,
});

export const operation = (
  id: string,
  path: string,
  effect: 'read' | 'write',
  requestBytes: number,
): WireServiceDescriptor['operations'][number] => ({
  id,
  path,
  effect,
  limits: limits(requestBytes),
  response: { kind: 'unary' },
});

export function descriptor(
  overrides: Partial<WireServiceDescriptor> = {},
): WireServiceDescriptor {
  return {
    service: SERVICE,
    revision: '1',
    maxInflight: 4,
    operations: [
      operation('status', '/status', 'read', 1024),
      operation('send', '/send', 'write', 350_000),
    ],
    ...overrides,
  };
}

/* Files and a real socket: the command as an operator or an installer runs it. */
export async function node() {
  const root = await tempRoot.shortRoot('wsv-');
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot: root });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  const writeProfile = async (
    wireServices: unknown,
    profile: Record<string, unknown> = {},
  ) => {
    await writeFileExactMode(
      paths.profileFile,
      `${JSON.stringify(
        HostAppsProfileSchema.parse({
          schema: 'host-apps-profile/v1',
          mode: 'systemd',
          nodeId: 'fixture-node',
          environment: 'development',
          stateRoot: paths.stateRoot,
          ...(wireServices === undefined ? {} : { wireServices }),
          ...profile,
        }),
      )}\n`,
      { mode: 0o600 },
    );
  };
  const wire = path.join(root, 'etc/fixture-wire.json');
  await mkdir(path.dirname(wire), { recursive: true });
  await writeFileExactMode(
    wire,
    JSON.stringify({
      untouched: { keep: 7 },
      services: { descriptors: ['/another/service.json'] },
    }),
    { mode: 0o600 },
  );
  const socketDirectory = path.join(root, 'run');
  await mkdirExactMode(socketDirectory, { mode: 0o700, recursive: true });
  const socketPath = path.join(socketDirectory, 'w.sock');
  const listener = Bun.listen({ unix: socketPath, socket: { data() {} } });
  await chmod(socketPath, 0o600);
  const descriptorFile = path.join(root, 'descriptor.json');
  await writeFile(descriptorFile, JSON.stringify(descriptor()));
  return {
    root,
    paths,
    wire,
    socketDirectory,
    socketPath,
    descriptorFile,
    writeProfile,
    listener,
  };
}

export async function run(
  entry: typeof runNodeServiceDeclare | typeof runNodeServiceWithdraw,
  root: string,
  args: string[],
) {
  const output: string[] = [];
  await entry({ targetRoot: root, args, write: (value) => output.push(value) });
  return JSON.parse(output.join(''));
}

export const declareArgs = (
  n: Awaited<ReturnType<typeof node>>,
  extra: string[] = [],
) => [
  '--service',
  SERVICE,
  '--descriptor',
  n.descriptorFile,
  '--socket',
  n.socketPath,
  '--endpoint-path',
  '/v1/campaigns',
  ...extra,
];

export const POLICY = {
  nodeConfigFile: '/etc/fixture-wire.json',
  namespaces: ['fixture-app.'],
  ceiling: {
    maxInflight: 8,
    requestBytes: 1_048_576,
    responseBytes: 1_048_576,
    timeoutMs: 30_000,
  },
  policies: [
    {
      service: '*.campaigns',
      readers: ['reader-node'],
      writers: [{ caller: 'operator-node', operations: ['send'] }],
    },
  ],
};
