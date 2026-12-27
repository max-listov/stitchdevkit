import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { timedFixture } from '../../../../../test/fixtures/fixture-timing.ts';
import { preparedTreeDigest } from '../../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { verifyRuntimeProgram } from '../../src/runtime/artifact.ts';
import { publishOnce } from './publish-once.ts';
import { owningPackageRoot, sourceDigest } from './source-digest.ts';

const APPS_CLI_ENTRY = path.resolve(import.meta.dir, '../../src/apps/cli.ts');
const APPS_CLI_BUNDLE_ENTRY = 'apps-cli.js';
const APPS_CLI_BUILD_TIMEOUT_MS = 120_000;
/** How long a process waits for another one building the same CLI: its build bound and a margin. */
const APPS_CLI_HOLD_LIMIT_MS = APPS_CLI_BUILD_TIMEOUT_MS + 60_000;

interface AppsCliRuntime {
  bun: string;
  platform: string;
  arch: string;
}

const RUNNING_RUNTIME: AppsCliRuntime = {
  bun: Bun.version,
  platform: process.platform,
  arch: process.arch,
};

/**
 * The name of the bundled `apps` CLI built from `sourceRoot`: what it was built from, never where.
 *
 * Inside a run that prepared the SDK archive of this very package, the run already holds the
 * digest of the whole author tree (`preparedTreeDigest`), so the CLI is named after that digest
 * and the runtime that builds it. Anywhere else — a bare `bun test` over a tree being edited, an
 * installed package — the sources are read and digested here.
 */
async function bundledAppsCliName(
  sourceRoot: string,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  runtime: AppsCliRuntime = RUNNING_RUNTIME,
): Promise<string> {
  const packageRoot = await owningPackageRoot(sourceRoot);
  const tree =
    packageRoot === null ? null : await preparedTreeDigest(packageRoot, environment);
  if (tree === null || packageRoot === null)
    return `apps-cli-${await sourceDigest(sourceRoot)}`;
  const digest = createHash('sha256')
    .update(
      [
        'prepared-tree',
        tree,
        runtime.bun,
        runtime.platform,
        runtime.arch,
        path.relative(packageRoot, sourceRoot),
      ].join('\0'),
    )
    .digest('hex');
  return `apps-cli-${digest.slice(0, 16)}`;
}

/**
 * Built in a subprocess: in-process `Bun.build` inside a covered test worker corrupted its own
 * module reads (EISDIR on real files). Each build prints one `apps-cli-build` fixture line, so a
 * run's log counts its builds.
 */
async function buildAppsCli(sourceRoot: string, scratch: string): Promise<void> {
  await timedFixture('apps-cli-build', async () => {
    const build = await runProcess(
      [
        'bun',
        Bun.resolveSync(path.join(sourceRoot, 'runtime/artifact-cli.js'), sourceRoot),
        APPS_CLI_ENTRY,
        scratch,
        APPS_CLI_BUNDLE_ENTRY,
        '--minify',
        ...(process.platform === 'linux' ? ['--splitting', '--no-darwin-native'] : []),
      ],
      process.cwd(),
      { timeoutMs: APPS_CLI_BUILD_TIMEOUT_MS },
    );
    if (build.exitCode !== 0) throw new Error(`Bundled apps CLI failed: ${build.stderr}`);
  });
}

let appsCliBundle: Promise<string> | null = null;

/**
 * The `apps` CLI, bundled once for the whole run and read once per process.
 *
 * Loopback nodes invoke `apps` over SSH on every deploy, rollback, verification and observation
 * query. Starting Bun on the raw TypeScript entrypoint re-transpiles the module graph on every
 * call; pointing those stand-in wrappers at one pre-built bundle keeps each invocation to one
 * file while verifying the bundle against its own inventory every time.
 */
export function bundledAppsCli(): Promise<string> {
  appsCliBundle ??= (async () => {
    const sourceRoot = path.resolve(path.dirname(APPS_CLI_ENTRY), '..');
    const root = path.join(
      os.tmpdir(),
      `devkit-apps-cli-${process.getuid?.() ?? 'shared'}`,
    );
    const graphRoot = path.join(root, `${await bundledAppsCliName(sourceRoot)}-v3`);
    await publishOnce(
      graphRoot,
      (scratch) => buildAppsCli(sourceRoot, scratch),
      APPS_CLI_HOLD_LIMIT_MS,
    );
    await verifyRuntimeProgram({ root: graphRoot, entry: APPS_CLI_BUNDLE_ENTRY });
    return path.join(graphRoot, APPS_CLI_BUNDLE_ENTRY);
  })();
  return appsCliBundle;
}
