import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  requireProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { withGateLock } from '../src/accountability/gate-lock.ts';

const GATE_LOCK_MODULE = path.resolve(
  import.meta.dir,
  '../src/accountability/gate-lock.ts',
);
const tempRoot = temporaryRoots();

async function consumer() {
  const root = await tempRoot('gate-lock-');
  const attestationPath = path.join(root, '.devkit/gates.json');
  return { root, attestationPath, lockPath: `${attestationPath}.lock` };
}

/** A verifier of this consumer that takes the gate and holds it until killed. */
async function holdingVerifier(held: Awaited<ReturnType<typeof consumer>>) {
  const script = path.join(held.root, 'holder.ts');
  await writeFile(
    script,
    `import { withGateLock } from ${JSON.stringify(GATE_LOCK_MODULE)};
await withGateLock(${JSON.stringify({ lockPath: held.lockPath, root: held.root, attestationPath: held.attestationPath })}, async () => {
  await Bun.write(${JSON.stringify(path.join(held.root, 'held'))}, 'x');
  await Bun.sleep(600_000);
});`,
  );
  const child = spawnUnderTest(['bun', script], {
    cwd: tmpdir(),
    stdout: 'ignore',
    stderr: 'ignore',
  });
  await until(() => existsSync(path.join(held.root, 'held')));
  return child;
}

test('a gate whose verifier was killed is taken over and run exactly once', async () => {
  const held = await consumer();
  const child = await holdingVerifier(held);
  child.kill('SIGKILL');
  await child.exited;
  let runs = 0;
  await withGateLock(held, async () => {
    runs += 1;
  });
  expect(runs).toBe(1);
});

test('a gate whose verifier is alive is kept, and the refusal names the holder', async () => {
  const held = await consumer();
  const child = await holdingVerifier(held);
  try {
    let runs = 0;
    const refusal = await withGateLock({ ...held, waitMs: 400 }, async () => {
      runs += 1;
    }).catch((error: unknown) => error);
    expect(runs).toBe(0);
    expect(refusal).toBeInstanceOf(Error);
    expect(String(refusal)).toContain('consumer gate verification');
    expect(String(refusal)).toContain(String(child.pid));
  } finally {
    await stopProcessGroup(child);
  }
});

test('the lock files of a gate in a git work tree do not show in git status while the gate runs', async () => {
  const held = await consumer();
  await requireProcess(['git', 'init', '-q'], held.root);
  let status = '';
  let lockPresent = false;
  await withGateLock(held, async () => {
    lockPresent = existsSync(held.lockPath);
    const shown = await requireProcess(
      ['git', 'status', '--porcelain', '--untracked-files=all'],
      held.root,
    );
    status = shown;
  });
  /* The lock is there to be hidden: the check would pass for a gate that held nothing. */
  expect(lockPresent).toBe(true);
  expect(status).not.toContain('gates.json.lock');
  /* A second run adds nothing: the entries are written once. */
  await withGateLock(held, async () => undefined);
  const exclude = await Bun.file(path.join(held.root, '.git/info/exclude')).text();
  expect(exclude.match(/\/\.devkit\/gates\.json\.lock$/gm)).toHaveLength(1);
});
