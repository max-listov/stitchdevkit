import { expect, test } from 'bun:test';
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { linkedCopy } from '../../../test/fixtures/linked-copy.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { installedSdkConsumer } from './fixtures/installed-sdk-consumer.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
/** One install serves both tests: neither changes it (the second works on a copy). */
let installation: ReturnType<typeof installedSdkConsumer> | undefined;
const installed = () => {
  installation ??= installedSdkConsumer(tempRoot);
  return installation;
};
const probe = path.resolve(import.meta.dir, 'fixtures/executable-resources-probe.ts');
const authorRoot = path.resolve(import.meta.dir, '..');

const OutcomeSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

/** One producer, run by the probe against `root`; the probe prints its verdict as the last line. */
async function outcome(root: string, action: string) {
  const result = await runProcess([process.execPath, probe, root, action], authorRoot, {
    timeoutMs: 120_000,
  });
  expect([action, result.exitCode, result.stderr]).toEqual([action, 0, '']);
  const last = result.stdout.split('\n').at(-1) ?? '';
  return OutcomeSchema.parse(JSON.parse(last));
}

function value(result: Awaited<ReturnType<typeof outcome>>): unknown {
  if (!result.ok) throw new Error(`the producer was expected to run: ${result.message}`);
  return result.value;
}

const ArtifactSchema = z.object({ files: z.array(z.string()) });
const CommandSchema = z.tuple([
  z.string(),
  z.literal('--no-env-file'),
  z.string(),
  z.string(),
]);
const RefusalSchema = z.object({
  status: z.literal('refused'),
  reason: z.string(),
  detail: z.string(),
});
const ResolvedSchema = z.object({ resolved: z.array(z.string()).min(10) });

/** What a producer finds in a tree that has every resource: the same answer in the author tree and an installed one. */
async function assertResourcesFound(root: string, extension: '.ts' | '.js') {
  const artifact = ArtifactSchema.parse(value(await outcome(root, 'artifact')));
  expect(artifact.files).toEqual(
    expect.arrayContaining([
      'release-launcher-guardian.js',
      'release-launcher.sh',
      'release-runner.js',
    ]),
  );

  const [executable, noEnvFlag, runner, manifest] = CommandSchema.parse(
    value(await outcome(root, 'project-run')),
  );
  expect([executable, noEnvFlag, manifest]).toEqual([
    process.execPath,
    '--no-env-file',
    '/run/launch.json',
  ]);
  expect(runner).toBe(
    path.join(root, `release/src/run/project/project-runner${extension}`),
  );
  expect(await Bun.file(runner).exists()).toBe(true);

  // The guard is found when the refusal is about the node, not about a program.
  const workload = RefusalSchema.parse(value(await outcome(root, 'workload')));
  expect(workload.reason).toBe(
    process.platform === 'linux'
      ? 'run-workload-policy-absent'
      : 'run-workload-platform-unsupported',
  );

  const { resolved } = ResolvedSchema.parse(value(await outcome(root, 'host-resources')));
  for (const file of resolved) {
    expect(file.endsWith(extension)).toBe(true);
    expect(await Bun.file(file).exists()).toBe(true);
  }
}

test('the five producers find their resources in the author tree and in an installed SDK that has no source', async () => {
  const { sdkRoot } = await installed();
  // The installed tree holds emitted JavaScript only: nothing here can be reached as `.ts`.
  const shipped = await readdir(path.join(sdkRoot, 'release/src'), { recursive: true });
  expect(shipped.filter((file) => /(?<!\.d)\.ts$/.test(file))).toEqual([]);
  expect(shipped).toContain('node/commands/multicall-compile.js');

  await assertResourcesFound(authorRoot, '.ts');
  await assertResourcesFound(sdkRoot, '.js');
}, 180_000);

/** A resource a producer starts, with the producer's action and a word its refusal must contain. */
const REFUSALS: ReadonlyArray<{
  missing: string;
  action: string;
  names: string;
}> = [
  {
    missing: 'release/src/artifact/launcher-guardian.js',
    action: 'artifact',
    names: './launcher-guardian.js',
  },
  {
    missing: 'release/src/runtime/artifact-cli.js',
    action: 'artifact',
    names: './runtime/artifact-cli.js',
  },
  {
    missing: 'release/src/artifact/release-launcher.sh',
    action: 'artifact',
    names: 'release-launcher.sh',
  },
  {
    missing: 'release/src/run/project/project-runner.js',
    action: 'project-run',
    names: './project-runner.js',
  },
  {
    missing: 'release/src/node/commands/multicall-compile.js',
    action: 'host-install',
    names: 'node/commands/multicall-compile.js',
  },
  {
    missing: 'release/src/node/commands/multicall-cli.js',
    action: 'host-install',
    names: 'node/commands/multicall-cli.js',
  },
];

test('a resource that is not there is refused by name, never replaced by another file', async () => {
  const { consumer, sdkRoot } = await installed();
  // A copy beside the install: its dependencies still resolve through the consumer's node_modules.
  const copy = path.join(consumer, 'sdk-copy');
  await linkedCopy(sdkRoot, copy);
  for (const { missing, action, names } of REFUSALS) {
    const file = path.join(copy, missing);
    const original = await Bun.file(file).bytes();
    await rm(file);
    try {
      const refused = await outcome(copy, action);
      expect([missing, refused.ok]).toEqual([missing, false]);
      if (!refused.ok)
        expect([missing, refused.message]).toEqual([
          missing,
          expect.stringContaining(names),
        ]);
    } finally {
      await Bun.write(file, original);
    }
  }

  // The workload launcher reports a missing guard as a typed refusal that says which program.
  const guard = path.join(copy, 'release/src/run/workload/guard-cli.js');
  const original = await Bun.file(guard).bytes();
  await rm(guard);
  try {
    if (process.platform === 'linux') {
      const refusal = RefusalSchema.parse(value(await outcome(copy, 'workload')));
      expect(refusal.reason).toBe('run-workload-guard-unavailable');
      expect(refusal.detail).toContain('./workload/guard-cli.js');
    }
  } finally {
    await Bun.write(guard, original);
  }

  // Put back, the same tree finds everything again: the refusals were about the missing files.
  await assertResourcesFound(copy, '.js');
}, 180_000);
