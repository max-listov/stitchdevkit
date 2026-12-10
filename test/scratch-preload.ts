import { afterAll, beforeEach } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from '../packages/sdk/src/command.ts';
import { acquireRunScratch } from '../packages/sdk/src/run-scratch.ts';
import { createInstallCacheOwner } from './fixtures/install-cache-owner.ts';
import { refuseTestDeploymentsInTheRealNode } from './fixtures/real-node-registry.ts';
import { refuseTheWholeSuiteOutsideAPlace } from './run-place-required.ts';

await refuseTheWholeSuiteOutsideAPlace();

/**
 * Give a bare `bun test` the same contained scratch the gates already give it.
 *
 * Eighty-four test files create temporary roots under `os.tmpdir()` behind a
 * hundred and thirty-two prefixes, and every one of them removes its own — in
 * an `afterEach`, in a `finally`, in a registered list. None of that survives a
 * killed worker, and none of it covers another file's leak, so the machine's
 * shared `/tmp` accumulates. Measured here: eight hundred and seventy release
 * roots, 2.1GB, and a release transaction refused at `gates-running` with
 * `ENOSPC` — reported by fourteen failing tests that had nothing to do with the
 * change being released, which is the most expensive way to learn that a disk
 * is full.
 *
 * The mechanism to contain it already existed and was already proven: the gate
 * runner acquires a run-owned scratch root and points `TMPDIR` at it, so every
 * `os.tmpdir()` beneath resolves inside a directory that dies with the run.
 * What had no such containment was the command a person actually types.
 *
 * So the isolation moves from the gate runner to the test run itself. One
 * assignment to the environment, which the suite otherwise forbids — that ban
 * exists because workers share a process and a test that assigns is read by
 * whichever test runs next; here the value is computed once per worker before
 * any test runs and is the same for all of them, which is the intent the ban
 * protects rather than the hazard it prevents. Written through `Bun.env`, which
 * `os.tmpdir()` reads, because this is a run-level setting rather than the
 * per-call configuration the lint rule is warning about.
 *
 * Per worker rather than per run, because a bare `bun test` has no leader to
 * create one root before the workers start. The bound comes from elsewhere:
 * each root carries its owner's pid, and the next run sweeps every root whose
 * owner is gone. What is left at rest is therefore one run's worth of roots,
 * not one per run ever executed.
 */
if (!Bun.env.DEVKIT_TEST_SCRATCH_OWNED) {
  const scratch = await acquireRunScratch({ prefix: 'test' });
  Bun.env.TMPDIR = scratch.root;
}

/*
 * A bare `bun test` gets its own node root, as the gates already do (`isolatedTestEnvironment`).
 * Without one, any test that reached the node's state through a default wrote the machine's own
 * files: a test application's identity sat in a real node's deployment registry and its release
 * journal, and the consumer of that journal rejected it as an unknown project for a day. The
 * refusal switch turns a test that still asks for the machine's own root into a red test.
 */
if (!Bun.env.DEVKIT_NODE_ROOT) {
  const nodeRoot = path.join(Bun.env.TMPDIR ?? tmpdir(), 'node-root');
  await mkdir(nodeRoot, { recursive: true });
  Bun.env.DEVKIT_NODE_ROOT = nodeRoot;
}
/*
 * A state root outside this run scratch is the developer's own: a bare `bun test` with
 * `XDG_STATE_HOME` set would write each test's gate freshness receipt into it. Only a root the
 * run itself handed down is kept.
 */
const runScratch = path.resolve(Bun.env.TMPDIR ?? tmpdir());
if (!path.resolve(Bun.env.XDG_STATE_HOME ?? '/').startsWith(`${runScratch}${path.sep}`)) {
  const xdgState = path.join(runScratch, 'xdg-state');
  await mkdir(xdgState, { recursive: true });
  Bun.env.XDG_STATE_HOME = xdgState;
}
Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = '1';

/*
 * A bare `bun test --parallel=N` on a TTY injects `FORCE_COLOR=1` into worker processes when
 * `NO_COLOR` was not already set, and a CLI or runner child that inherits it wraps numeric or
 * stderr output in ANSI escapes. Deleting it here clears this worker's own `Bun.env`, and with it
 * every child given an environment taken from that (`runProcess` and other spawns that pass an
 * explicit `env`). It does not reach a `Bun.spawn` without `env`, which inherits the environment
 * the worker was started with. What keeps Bun from injecting the override at all is `NO_COLOR=1`
 * at launch: the gate runs set it, and a direct run on a TTY is started as `NO_COLOR=1 bun test …`.
 * Tests that exercise `FORCE_COLOR=1` pass it to their child explicitly.
 */
delete Bun.env.FORCE_COLOR;
delete Bun.env.COLORTERM;
for (const name of Object.keys(BUN_INSPECTOR_STRIPPED_ENVIRONMENT)) delete Bun.env[name];

/*
 * One process-owning lease per isolated file. Every test gets fresh install bytes below it;
 * completed test caches are removed before the next test. The file's final release stops all
 * processes that inherited any of its cache paths, including failure paths. The outer run still
 * owns crash recovery. A kernel liveness scan per unit test repeats the same file boundary
 * thousands of times without providing another dependency-isolation boundary.
 */
const fileCache = await createInstallCacheOwner();
Bun.env.BUN_INSTALL_CACHE_DIR = await fileCache.nextTest();
beforeEach(async () => {
  Bun.env.BUN_INSTALL_CACHE_DIR = await fileCache.nextTest();
});
afterAll(async () => {
  await fileCache.release();
});

/*
 * Every file ends by reading the machine's own registry of deployment roots: a deployment rooted in
 * a temporary directory there is a test that reached the node instead of its own root, and the next
 * release of that fixture would take the root a finished run left behind. The proof of this guard
 * names another registry (`DEVKIT_TEST_REAL_NODE_REGISTRY`); nothing else does.
 */
afterAll(async () => {
  await refuseTestDeploymentsInTheRealNode(Bun.env.DEVKIT_TEST_REAL_NODE_REGISTRY);
});
