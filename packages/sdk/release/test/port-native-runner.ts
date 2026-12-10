import { beforeAll } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { preparedTreeDigest } from '../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { cachedCompilation } from './fixtures/compiled-binary.ts';
import { owningPackageRoot, sourceDigest } from './fixtures/source-digest.ts';
import type { portNativeFixture } from './port-native-fixture.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
let binaryRoot: string;
let binary: string;

/** Content-addressed cache key for the compiled port-binding test runner. */
async function portBinaryName(entrypoint: string): Promise<string> {
  const sourceRoot = path.dirname(
    Bun.resolveSync('stitchdevkit/release', import.meta.dir),
  );
  const packageRoot = await owningPackageRoot(sourceRoot);
  const tree = packageRoot === null ? null : await preparedTreeDigest(packageRoot);
  const sdkKey =
    tree !== null && packageRoot !== null
      ? ['prepared-tree', tree, path.relative(packageRoot, sourceRoot)].join('\0')
      : `source:${await sourceDigest(sourceRoot)}`;
  const fixtureDir = path.dirname(entrypoint);
  const fixtureInputs = [
    entrypoint,
    path.join(fixtureDir, 'port-binding-config.ts'),
    path.join(fixtureDir, 'bound-release-project.ts'),
  ];
  const hash = createHash('sha256');
  hash.update(
    ['port-binding-cli', sdkKey, Bun.version, process.platform, process.arch].join('\0'),
  );
  for (const file of fixtureInputs) {
    hash.update('\0');
    hash.update(path.basename(file));
    hash.update('\0');
    hash.update(await readFile(file));
  }
  return `port-binding-cli-${hash.digest('hex').slice(0, 16)}`;
}

beforeAll(async () => {
  binaryRoot = await tempRoot('port-native-');
  binary = path.join(binaryRoot, 'runner');
  const entrypoint = path.join(import.meta.dir, 'fixtures/port-binding-cli.ts');
  await cachedCompilation({
    name: await portBinaryName(entrypoint),
    destination: binary,
    compileInto: async (staged) => {
      const { exitCode: code, stderr } = await runProcess(
        [process.execPath, 'build', '--compile', entrypoint, '--outfile', staged],
        process.cwd(),
        { timeoutMs: 115_000 },
      );
      if (code !== 0) throw new Error(stderr);
    },
  });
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
