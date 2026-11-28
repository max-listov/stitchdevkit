import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess, runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/consumer-verify-cli.ts');

/** A consumer on a signed release, and the node root of a machine that approved the key that signed it. */
async function machineAndConsumer(command: string) {
  const root = await tempRoot('devkit-verify-gate-');
  const origin = await createTestOrigin({ root: path.join(root, 'origin-root') });
  const nodeRoot = path.join(root, 'node');
  const profile = path.join(nodeRoot, 'etc/stitchdevkit/origin-profile.json');
  const publicKeyPath = path.join(root, 'origin-public.pem');
  await mkdir(path.dirname(profile), { recursive: true });
  await writeFile(publicKeyPath, origin.publicKeyPem);
  await writeFile(
    profile,
    JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: origin.originRoot,
      publicKeyPath,
    }),
  );
  const consumer = path.join(root, 'consumer');
  const archive = 'stitchdevkit-1.2.3.tgz';
  await mkdir(path.join(consumer, '.devkit/archives'), { recursive: true });
  await writeFile(path.join(consumer, '.devkit/archives', archive), 'artifact');
  await writeFile(path.join(consumer, '.gitignore'), '.devkit/archives/\n');
  await writeFile(
    path.join(consumer, 'package.json'),
    `${JSON.stringify({ devDependencies: { stitchdevkit: `file:.devkit/archives/${archive}` } })}\n`,
  );
  await writeFile(
    path.join(consumer, '.devkit/gate.json'),
    `${JSON.stringify({ schemaVersion: 1, commands: [command] })}\n`,
  );
  await writeFile(
    path.join(consumer, '.devkit/dependencies.json'),
    `${JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version: '1.2.3',
        archiveName: archive,
        archiveBytes: 'artifact',
      }),
      archive: `.devkit/archives/${archive}`,
      packageFiles: ['package.json'],
    })}\n`,
  );
  await requireProcess(['git', 'init', '-q', '-b', 'main'], consumer);
  await requireProcess(['git', 'config', 'user.email', 't@example.invalid'], consumer);
  await requireProcess(['git', 'config', 'user.name', 'T'], consumer);
  await requireProcess(['git', 'add', '.'], consumer);
  await requireProcess(['git', 'commit', '-qm', 'fixture'], consumer);
  return { consumer, nodeRoot };
}

test('--gate runs the declared gate once and prints the state it leaves, and a failing gate fails the command', async () => {
  const green = await machineAndConsumer('bun -e "process.exit(0)"');
  const ran = await runProcess(['bun', CLI, '--gate', green.consumer], green.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: green.nodeRoot },
  });
  expect(ran.exitCode, ran.stderr).toBe(0);
  const printed = JSON.parse(ran.stdout);
  expect(printed.gates).toBe('executed');
  expect(
    printed.state.dependencies.map((entry: { state: string }) => entry.state),
  ).toEqual(['verified']);
  /* The control: a gate that fails is not a green verification. */
  const red = await machineAndConsumer('bun -e "process.exit(3)"');
  const failed = await runProcess(['bun', CLI, '--gate', red.consumer], red.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: red.nodeRoot },
  });
  expect(failed.exitCode).not.toBe(0);
  /* Without the flag the command only verifies the installed release and runs no gate. */
  const verified = await runProcess(['bun', CLI, green.consumer], green.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: green.nodeRoot },
  });
  expect(verified.exitCode, verified.stderr).toBe(0);
  expect(JSON.parse(verified.stdout).version).toBe('1.2.3');
}, 120_000);

/*
 * The gate's own tests run inside a gate, which names its held run to them, so the path outside a
 * place was never taken: there `--gate` starts itself through `devkit-run`, and on a node
 * without an envelope the copy it started did the same again, without end — the release smoke's
 * consumer hung on it for its whole deadline.
 */
test('outside a run place on a node without an envelope --gate runs the gate once and ends', async () => {
  const counted = await tempRoot('devkit-verify-gate-once-');
  const runs = path.join(counted, 'runs');
  const value = await machineAndConsumer(`echo run >> ${runs}`);
  const ran = await runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
    environmentWith: {
      DEVKIT_NODE_ROOT: value.nodeRoot,
      DEVKIT_NODE_RUN: undefined,
      DEVKIT_GATE_ADMITTED: undefined,
    },
    timeoutMs: 60_000,
  });
  expect(ran.exitCode, ran.stderr).toBe(0);
  expect(JSON.parse(ran.stdout.slice(ran.stdout.indexOf('{'))).gates).toBe('executed');
  expect(await readFile(runs, 'utf8')).toBe('run\n');
}, 120_000);

test('a parallel writer cannot attest bytes outside the checked snapshot', async () => {
  const held = await tempRoot('devkit-gate-drift-');
  const ready = path.join(held, 'ready');
  const release = path.join(held, 'release');
  const gate = path.join(held, 'gate.ts');
  const untilModule = new URL('../../../test/fixtures/until.ts', import.meta.url)
    .pathname;
  await writeFile(
    gate,
    `import { until } from ${JSON.stringify(untilModule)};
const checked = await Bun.file('source.ts').text();
await Bun.write(${JSON.stringify(ready)}, checked);
await until(() => Bun.file(${JSON.stringify(release)}).exists());
if (checked !== 'old' && checked !== 'new') process.exit(3);
`,
  );
  const value = await machineAndConsumer(`bun ${gate}`);
  await writeFile(path.join(value.consumer, 'source.ts'), 'old');
  const run = () =>
    runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
      environmentWith: { DEVKIT_NODE_ROOT: value.nodeRoot },
    });
  const running = run();
  try {
    await until(() => Bun.file(ready).exists());
    expect(await readFile(ready, 'utf8')).toBe('old');
    await writeFile(path.join(value.consumer, 'source.ts'), 'new');
  } finally {
    await writeFile(release, 'continue');
  }
  const refused = await running;
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain('gate-source-changed-during-run');
  expect(await Bun.file(path.join(value.consumer, '.devkit/gates.json')).exists()).toBe(
    false,
  );
  const checked = await run();
  expect(checked.exitCode, checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout).gates).toBe('executed');
  expect(await readFile(ready, 'utf8')).toBe('new');
  const reused = await run();
  expect(reused.exitCode, reused.stderr).toBe(0);
  expect(JSON.parse(reused.stdout).gates).toBe('reused');
});

test('declared generated output can change, while source-rewriting gates require another run', async () => {
  for (const excluded of [true, false]) {
    const value = await machineAndConsumer(
      'test -f generated.txt || echo generated > generated.txt',
    );
    if (excluded)
      await writeFile(
        path.join(value.consumer, '.devkit/gate.json'),
        JSON.stringify({
          schemaVersion: 1,
          commands: ['test -f generated.txt || echo generated > generated.txt'],
          impact: { excludedPaths: ['generated.txt'] },
        }),
      );
    const run = () =>
      runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
        environmentWith: { DEVKIT_NODE_ROOT: value.nodeRoot },
      });
    const first = await run();
    if (excluded) expect(first.exitCode, first.stderr).toBe(0);
    else {
      expect(first.exitCode).not.toBe(0);
      expect(first.stderr).toContain('gate-source-changed-during-run');
    }
    const stable = await run();
    expect(stable.exitCode, stable.stderr).toBe(0);
    expect(JSON.parse(stable.stdout).gates).toBe(excluded ? 'reused' : 'executed');
  }
});
