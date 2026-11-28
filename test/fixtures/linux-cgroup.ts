import { afterEach } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from './until.ts';

/**
 * Set by the runners of the native lanes — `bun run test:native` and the installed lane — for the
 * tests they start, and by nothing else. Both run inside `enterGateRun`, so a test that sees it is
 * inside the run the node admitted and sized.
 */
export const NATIVE_LANE_ENVIRONMENT = 'DEVKIT_NATIVE_LANE';

/** A fresh, lane-owned path for the Next application built by its PM2 fixtures. */
export const NATIVE_NEXT_TEMPLATE = 'DEVKIT_TEST_NATIVE_NEXT_TEMPLATE';

export function nativeLaneEnvironment(scratchRoot: string) {
  return {
    [NATIVE_LANE_ENVIRONMENT]: '1',
    DEVKIT_REQUIRE_NATIVE: '1',
    [NATIVE_NEXT_TEMPLATE]: path.join(scratchRoot, 'next-pm2-template'),
  };
}

/**
 * Refuses a native fixture that would run outside a native lane.
 *
 * A native fixture starts real PM2 daemons, browsers and databases, and the only bound on them
 * is the run it is inside: the lane runners enter the node's admitted run, sized by its envelope
 * and admitted only with the headroom to hold it. A bare `bun test` of the same file from a login
 * shell has none of that. Measured on a shared development node: four browser cases of one native
 * file, started that way, took the free memory from 8.3 GiB to 1.2 GiB in ninety seconds and the
 * kernel answered with a global OOM that killed services of other users; a second bare run of
 * four native files thirty-five seconds later was cut down by the slice limit only after its compilers and
 * its PM2 daemon had taken 3 GiB of it. The fixture cannot ask the node for its envelope itself:
 * a test reads a node root of its own, never the machine's. So the lane says so, and the way to
 * run one native file is the lane with that file (`bun run test:native <file>`).
 */
export function assertInsideNativeLane(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): void {
  if (environment[NATIVE_LANE_ENVIRONMENT] === '1') return;
  throw new Error(
    'native-fixture-outside-native-lane: a native fixture runs only inside the admitted native lane; run it as `bun run test:native <file>`',
  );
}

const scopes = new Set<string>();
let cleanupInstalled = false;

/** A fixture inherits the admitted run's limits while unrelated parallel workers stay outside. */
export async function nativeScopeCommand(
  argv: readonly [string, ...string[]],
  scratch: string,
): Promise<[string, ...string[]]> {
  if (
    process.platform !== 'linux' ||
    process.geteuid?.() !== 0 ||
    argv[0] !== process.execPath
  )
    throw new Error('native-fixture-cgroup-requires-root-bun');
  const membership = (await readFile('/proc/self/cgroup', 'utf8'))
    .split('\n')
    .find((line) => line.startsWith('0::'))
    ?.slice(3);
  if (
    !membership?.startsWith('/') ||
    membership.split('/').some((part) => part === '..' || part === '.')
  )
    throw new Error('native-fixture-cgroup-unavailable');
  assertInsideNativeLane();
  const scope = path.join('/sys/fs/cgroup', membership, `devkit-test-${randomUUID()}`);
  await mkdir(scope);
  scopes.add(scope);
  if (!cleanupInstalled) {
    cleanupInstalled = true;
    afterEach(async () => {
      for (const directory of [...scopes]) {
        // PM2's successful kill reply can precede the daemon's actual kernel exit.
        await until(
          async () =>
            (await readFile(path.join(directory, 'cgroup.events'), 'utf8')).includes(
              'populated 0',
            ),
          5000,
          'native fixture cgroup remained populated after its own cleanup',
        );
        // rmdir refuses a populated cgroup; cleanup never kills an unidentified process.
        await rmdir(directory);
        scopes.delete(directory);
      }
    });
  }
  const preload = path.join(scratch, `native-scope-${randomUUID()}.ts`);
  await writeFile(
    preload,
    `import {writeFile} from 'node:fs/promises';\nawait writeFile(${JSON.stringify(path.join(scope, 'cgroup.procs'))}, String(process.pid));\n`,
  );
  // Flags follow the builtin verb: before it, Bun can dispatch a same-named package script.
  return argv[1] === 'test'
    ? [argv[0], 'test', '--preload', preload, ...argv.slice(2)]
    : [argv[0], '--preload', preload, ...argv.slice(1)];
}
