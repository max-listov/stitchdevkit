import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { timedFixture } from '../../../../../test/fixtures/fixture-timing.ts';
import { preparedTreeDigest } from '../../../../../test/fixtures/prepared-sdk.ts';
import { runProcess } from '../../../../../test/fixtures/run-process.ts';
import { verifyRuntimeProgram } from '../../src/runtime/artifact.ts';
import { publishOnce } from './publish-once.ts';
import { owningPackageRoot, sourceDigest } from './source-digest.ts';

const ENGINE_ENTRY = 'engine.js';
const ENGINE_BUILD_TIMEOUT_MS = 120_000;
/** How long a process waits for another one building the same engine: its build bound and a margin. */
const ENGINE_HOLD_LIMIT_MS = ENGINE_BUILD_TIMEOUT_MS + 60_000;

interface EngineRuntime {
  bun: string;
  platform: string;
  arch: string;
}

const RUNNING_RUNTIME: EngineRuntime = {
  bun: Bun.version,
  platform: process.platform,
  arch: process.arch,
};

/**
 * The name of the engine built from `sourceRoot`: what it was built from, never where.
 *
 * Inside a run that prepared the SDK archive of this very package, the run already holds the
 * digest of the whole author tree (`preparedTreeDigest`), and asks again at its end whether the
 * tree still has it; the engine is named after that digest and the runtime that builds it, so the
 * run reads its tree once instead of once per test file. Anywhere else — a bare `bun test` over a
 * tree being edited, an installed package — the sources are read and digested here.
 *
 * `runtime` is the Bun and the platform the engine is built by; a test names another to see the
 * name follow.
 */
export async function loopbackEngineName(
  sourceRoot: string,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  runtime: EngineRuntime = RUNNING_RUNTIME,
): Promise<string> {
  const packageRoot = await owningPackageRoot(sourceRoot);
  const tree =
    packageRoot === null ? null : await preparedTreeDigest(packageRoot, environment);
  if (tree === null || packageRoot === null)
    return `engine-${await sourceDigest(sourceRoot)}`;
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
  return `engine-${digest.slice(0, 16)}`;
}

/**
 * Built in a subprocess: in-process `Bun.build` inside a covered test worker corrupted its own
 * module reads (EISDIR on real files). Each build prints one `loopback-engine-build` fixture line,
 * so a run's log counts its builds.
 */
async function buildEngine(sourceRoot: string, scratch: string): Promise<void> {
  await timedFixture('loopback-engine-build', async () => {
    const build = await runProcess(
      [
        'bun',
        Bun.resolveSync(path.join(sourceRoot, 'runtime/artifact-cli.js'), sourceRoot),
        Bun.resolveSync(path.join(sourceRoot, 'index.js'), sourceRoot),
        scratch,
        ENGINE_ENTRY,
      ],
      process.cwd(),
      { timeoutMs: ENGINE_BUILD_TIMEOUT_MS },
    );
    if (build.exitCode !== 0)
      throw new Error(`Loopback engine bundle failed: ${build.stderr}`);
  });
}

let engineBundle: Promise<string> | null = null;

/**
 * The engine, bundled once for the whole run and read once per process.
 *
 * Each host builds its own release runner, and that build resolves whatever the runner imports.
 * Pointing every generated host at one pre-built engine keeps those builds down to four local
 * files: no module resolution into the workspace, no dependency on a node_modules that this
 * project does not have, and the same bundle in every host of a run.
 *
 * The run's own temporary root, named for the user, holds a directory named for what it was built
 * from. A fixed `/tmp/devkit-loopback-engine` belongs to whoever created it first: a bundle
 * written by a privileged run leaves the unprivileged gates unable to rebuild it, and which of the
 * two goes first is a matter of luck. The companion cache in `compiled-binary.ts` failed a release
 * exactly that way. A modification time is not the content either, so the name decides: a bundle
 * built from other sources has another name and is never read. What is read is checked against
 * its own inventory every time.
 */
export function bundledEngine(): Promise<string> {
  engineBundle ??= (async () => {
    const sourceRoot = path.dirname(
      Bun.resolveSync('stitchdevkit/release', import.meta.dir),
    );
    const root = path.join(
      os.tmpdir(),
      `devkit-loopback-engine-${process.getuid?.() ?? 'shared'}`,
    );
    const graphRoot = path.join(root, await loopbackEngineName(sourceRoot));
    await publishOnce(
      graphRoot,
      (scratch) => buildEngine(sourceRoot, scratch),
      ENGINE_HOLD_LIMIT_MS,
    );
    await verifyRuntimeProgram({ root: graphRoot, entry: ENGINE_ENTRY });
    return path.join(graphRoot, ENGINE_ENTRY);
  })();
  return engineBundle;
}
