import { beforeAll } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { portNativeFixture } from './port-native-fixture.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
let binaryRoot: string;
let binary: string;
beforeAll(async () => {
  binaryRoot = await tempRoot('port-native-');
  binary = path.join(binaryRoot, 'runner');
  const { exitCode: code, stderr } = await runProcess(
    [
      process.execPath,
      'build',
      '--compile',
      path.join(import.meta.dir, 'fixtures/port-binding-cli.ts'),
      '--outfile',
      binary,
    ],
    process.cwd(),
    { timeoutMs: 115_000 },
  );
  if (code !== 0) throw new Error(stderr);
}, 120_000);
export async function runPortNative(
  f: Awaited<ReturnType<typeof portNativeFixture>>,
  args: string[],
) {
  const {
    exitCode: code,
    stdout,
    stderr,
  } = await runProcess([binary, ...args], process.cwd(), {
    exact: true,
    environmentWith: {
      DEVKIT_PORT_FIXTURE: f.configFile,
      HOME: f.root,
      XDG_CONFIG_HOME: path.join(f.root, 'config'),
      DEVKIT_NODE_ROOT: path.join(f.root, 'ambient-node'),
    },
  });
  return { code, stdout, stderr };
}
export const reservationRecoveryArgs = (
  f: Awaited<ReturnType<typeof portNativeFixture>>,
) => [
  'recover-deployment-reservations',
  '--sha',
  f.request.sha,
  '--request',
  f.request.requestId,
  '--expected-revision',
  String(f.request.expectedRevision),
  '--expected-digest',
  f.request.expectedDigest,
  '--node-state-root',
  f.stateRoot,
  '--node-profile-file',
  f.config.nodeProfileFile,
];
