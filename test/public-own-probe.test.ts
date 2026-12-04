import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { packedFixtureConsumer } from './fixtures/packed-fixture-consumer.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const FIXTURES = path.resolve(import.meta.dir, '../packages/sdk/release/test/fixtures');

/** The engine's attempt loop, where the fixture runner names it in the source tree. */
const ENGINE_IN_SOURCE = "'../../src/engine/stages/probe-attempts.ts'";
/** The same module of the installed package: what its own `runReleaseProjectCommand` reaches. */
const ENGINE_INSTALLED =
  "'./node_modules/stitchdevkit/release/src/engine/stages/probe-attempts.js'";

test("a project's own probe reports its failure through the public export and the packed runner retries it", async () => {
  const root = await tempRoot('public-own-probe-');
  const consumer = await packedFixtureConsumer({
    root,
    name: 'own-probe-consumer',
    fixtures: ['portable-project.ts', 'probe-context.ts', 'own-probe-consumer.ts'],
    installTimeoutMs: 60_000,
  });

  /*
   * The probe passed the consumer's own typecheck above with the package's declarations. What it
   * holds of the package is its public name alone: no path into the installation, no header
   * parsing of its own.
   */
  const probe = await readFile(path.join(consumer, 'own-probe-consumer.ts'), 'utf8');
  expect(probe).toContain("from 'stitchdevkit/release'");
  expect(probe).not.toContain('node_modules');
  expect(probe.toLowerCase()).not.toContain('retry-after');

  const runner = await readFile(path.join(FIXTURES, 'own-probe-runner.ts'), 'utf8');
  expect(runner.split(ENGINE_IN_SOURCE)).toHaveLength(2);
  await writeFile(
    path.join(consumer, 'own-probe-runner.ts'),
    runner
      .replaceAll(ENGINE_IN_SOURCE, ENGINE_INSTALLED)
      .replaceAll("'../../src/index.ts'", "'stitchdevkit/release'"),
  );

  /* The compilation that makes `release-runner.js`, run from the installed package. */
  const artifactRoot = path.join(root, 'artifact');
  await requireProcess(
    [
      process.execPath,
      'node_modules/stitchdevkit/release/src/runtime/artifact-cli.js',
      path.join(consumer, 'own-probe-runner.ts'),
      artifactRoot,
      'release-runner.js',
    ],
    consumer,
  );
  const bundle = await readFile(path.join(artifactRoot, 'release-runner.js'), 'utf8');
  /* One class in the runner: a second copy would be bundled under a numbered name. */
  expect(bundle.match(/^class ReleaseProbeFailure\w* extends Error/gmu)).toEqual([
    'class ReleaseProbeFailure extends Error',
  ]);

  const output = await requireProcess(
    [process.execPath, path.join(artifactRoot, 'release-runner.js')],
    consumer,
  );
  const line = output.split('\n').find((entry) => entry.startsWith('own-probe-run '));
  expect(line).toBeDefined();
  const run = JSON.parse((line ?? '').slice('own-probe-run '.length));

  const failed = (classification: string, responseStatus: number | null) => ({
    outcome: 'failed',
    classification,
    responseStatus,
  });
  const passed = { outcome: 'passed', classification: null, responseStatus: 200 };

  expect(run.readiness.attempts).toEqual([failed('transient-readiness', 503), passed]);
  /* `Retry-After: 1` outlasts the probe's zero backoff: the second request waited for it. */
  expect(run.readiness.waitedMs).toBeGreaterThanOrEqual(1_000);
  expect(run.transport.attempts).toEqual([failed('transient-transport', 200), passed]);

  /* Final on the first of three declared attempts. */
  expect(run.semantic).toMatchObject({
    attempts: [failed('semantic', 200)],
    thrown: 'ReleaseProbeFailure',
    kind: 'semantic',
  });
  /* Each factory by itself, from a probe that reads no HTTP answer. */
  expect(run.dependency.attempts).toEqual([
    failed('transient-transport', null),
    failed('transient-readiness', 503),
    { outcome: 'passed', classification: null, responseStatus: null },
  ]);
  expect(run.plainError).toEqual({
    attempts: [failed('runtime', null)],
    thrown: 'Error',
    kind: null,
  });
  /*
   * The engine and the project both read the class, not the name or the fields: another class is
   * `runtime` to the one and no failure kind to the other.
   */
  expect(run.lookAlike).toEqual({
    attempts: [failed('runtime', null)],
    thrown: 'ReleaseProbeFailure',
    kind: null,
  });
}, 180_000);
