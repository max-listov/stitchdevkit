import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  createDirectoryByteMeasurement,
  measureDirectoryBytes,
} from '../src/directory-bytes.ts';
import { mkdirExactMode } from '../src/exact-mode-directory.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('directory-bytes-');
  return root;
}

test('measurement counts logical file bytes without traversing external links', async () => {
  const root = await fixture();
  const directory = path.join(root, 'inside');
  await mkdir(directory);
  await writeFile(path.join(directory, 'one'), 'abc');
  await mkdir(path.join(directory, 'nested'));
  await writeFile(path.join(directory, 'nested/two'), 'defgh');
  await writeFile(path.join(root, 'outside'), 'outside does not count');
  await symlink(path.join(root, 'outside'), path.join(directory, 'link'));
  await symlink(root, path.join(directory, 'directory-link'));
  expect(await measureDirectoryBytes(directory)).toBe(8);
});

test('on the disk a tree takes what du says, its small files and directories by their blocks', async () => {
  const root = await fixture();
  await mkdir(path.join(root, 'nested'));
  for (let n = 0; n < 50; n += 1)
    await writeFile(path.join(root, 'nested', String(n)), 'x'.repeat(100));
  await link(path.join(root, 'nested/0'), path.join(root, 'again'));
  const du = await runProcess(['du', '-sk', root], root);
  expect(await measureDirectoryBytes(root)).toBe(5_000);
  expect(await measureDirectoryBytes(root, { onDisk: true })).toBe(
    Number(du.stdout.split('\t')[0]) * 1024,
  );
});

test('a file with several names is counted once, and two files of equal size twice', async () => {
  const root = await fixture();
  const tree = path.join(root, 'tree');
  await mkdir(path.join(tree, 'a'), { recursive: true });
  await mkdir(path.join(tree, 'b'));
  await writeFile(path.join(tree, 'a/object'), 'x'.repeat(100));
  await link(path.join(tree, 'a/object'), path.join(tree, 'b/object-name'));
  expect(await measureDirectoryBytes(tree)).toBe(100);
  expect(await measureDirectoryBytes(tree, { mode: 'live' })).toBe(100);
  await writeFile(path.join(tree, 'b/copy'), 'x'.repeat(100));
  expect(await measureDirectoryBytes(tree)).toBe(200);
});

test('missing, non-directory and linked roots refuse instead of reporting zero', async () => {
  const root = await fixture();
  const missing = path.join(root, 'missing');
  await expect(measureDirectoryBytes(missing)).rejects.toMatchObject({
    message: `run-scratch-measurement-unavailable: ${missing}`,
    cause: { code: 'ENOENT' },
  });
  const file = path.join(root, 'file');
  await writeFile(file, 'abcd');
  await expect(measureDirectoryBytes(file)).rejects.toMatchObject({
    cause: { message: 'run-scratch-root-not-directory' },
  });
  const link = path.join(root, 'link');
  await symlink(root, link);
  await expect(measureDirectoryBytes(link)).rejects.toMatchObject({
    cause: { message: 'run-scratch-root-not-directory' },
  });
});

for (const mode of ['stable', 'live'])
  test(`a queued directory replaced by an external symlink refuses the changed identity (${mode})`, async () => {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/directory-bytes-race.ts'),
        mode,
      ],
      process.cwd(),
    );
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({
      outcome: { status: 'refused', cause: 'run-scratch-directory-changed' },
      swapped: true,
      linked: true,
      walks: 1,
    });
  });

for (const [scenario, expected] of [
  ['measured-again', { outcome: { status: 'measured', bytes: 8 }, walks: 2 }],
  [
    'replaced-at-every-walk',
    { outcome: { status: 'refused', cause: 'run-scratch-directory-changed' }, walks: 3 },
  ],
] as const)
  test(`a tree being written is walked again when an entry became a link under the walk (${scenario})`, async () => {
    const { exitCode, stdout, stderr } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/directory-bytes-race.ts'),
        scenario,
      ],
      process.cwd(),
    );
    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    /* What lies behind the link is not of this tree, and is not counted. */
    expect(JSON.parse(stdout)).toMatchObject({ ...expected, linked: true });
  });

testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    existsSync('/usr/bin/node') ? null : '/usr/bin/node',
    existsSync('/var/tmp') ? null : '/var/tmp',
  ),
)(
  'unreadable native scratch retains EACCES rather than certifying a zero-byte tree',
  async () => {
    // Another user must be able to reach the tree through every ancestor, which the run's
    // private temporary directory does not allow; /var/tmp is traversable by design.
    const root = await tempRoot.under('/var/tmp', 'directory-bytes-');
    await chmod(root, 0o755);
    await mkdirExactMode(path.join(root, 'hidden'), { mode: 0o700, recursive: false });
    await writeFile(path.join(root, 'visible'), 'visible');
    await writeFile(path.join(root, 'hidden/payload'), 'hidden payload');
    const module = path.resolve(import.meta.dir, '../src/directory-bytes.ts');
    const script = `
import {measureDirectoryBytes} from ${JSON.stringify(module)};
process.setgroups([]); process.setgid(65534); process.setuid(65534);
let outcome;
try {outcome={status:'measured',bytes:await measureDirectoryBytes(${JSON.stringify(root)})};}
catch(error){outcome={status:'refused',reason:error.message,cause:error.cause?.code};}
console.log(JSON.stringify(outcome));`;
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      ['/usr/bin/node', '--input-type=module', '--eval', script],
      process.cwd(),
    );
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toEqual({
      status: 'refused',
      reason: `run-scratch-measurement-unavailable: ${path.join(root, 'hidden')}`,
      cause: 'EACCES',
    });
  },
);

for (const mode of ['stable', 'live'])
  test(`an unreadable directory refuses in ${mode} mode instead of counting zero bytes`, async () => {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/directory-bytes-churn.ts'),
        'unreadable-directory',
        mode,
      ],
      process.cwd(),
    );
    expect(code).toBe(0);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({
      status: 'refused',
      reason: expect.stringMatching(/^run-scratch-measurement-unavailable: .*volatile$/),
      cause: 'EACCES',
    });
  });

for (const scenario of ['unlink', 'rmdir', 'eio', 'eacces', 'retry-eacces']) {
  test(`live scratch reconciles only proven disappearance (${scenario})`, async () => {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/directory-bytes-churn.ts'),
        scenario,
      ],
      process.cwd(),
    );
    expect(code).toBe(0);
    expect(stderr).toBe('');
    const outcome = JSON.parse(stdout);
    if (scenario === 'unlink' || scenario === 'rmdir')
      expect(outcome).toEqual({ status: 'measured', bytes: 5, changed: true });
    else
      expect(outcome).toMatchObject({
        status: 'refused',
        cause: scenario === 'eio' ? 'EIO' : 'EACCES',
      });
  });
}

test('repeated live measurement retains the original root identity and refuses replacement or symlink', async () => {
  const root = await fixture();
  const scratch = path.join(root, 'scratch');
  await mkdir(scratch);
  await writeFile(path.join(scratch, 'kept'), '12345');
  const measure = await createDirectoryByteMeasurement(scratch, { mode: 'live' });
  expect(await measure()).toBe(5);
  await rename(scratch, `${scratch}.retained`);
  await mkdir(scratch);
  await expect(measure()).rejects.toMatchObject({
    cause: { message: 'run-scratch-directory-changed' },
  });
  await rm(scratch, { recursive: true });
  await symlink(`${scratch}.retained`, scratch);
  await expect(measure()).rejects.toMatchObject({
    cause: { message: 'run-scratch-root-not-directory' },
  });
});

for (const scenario of ['replacement', 'missing', 'unchanged'])
  test(`missing scan reobserves root identity without certifying zero (${scenario})`, async () => {
    const result = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/directory-bytes-root-race.ts'),
        scenario,
      ],
      process.cwd(),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'refused',
      reason: expect.stringMatching(/^run-scratch-measurement-unavailable:/),
      cause: scenario === 'replacement' ? 'run-scratch-directory-changed' : 'ENOENT',
      injected: true,
    });
  });

test('a live measurement survives a tree whose entries change kind while it is walked', async () => {
  const root = await fixture();
  const churn = path.join(root, 'cache');
  await mkdir(churn);
  await writeFile(path.join(root, 'kept'), 'abcd');
  let churning = true;
  const flipping = (async () => {
    for (let round = 0; churning; round += 1) {
      for (const name of ['a', 'b', 'c', 'd']) {
        const target = path.join(churn, `@T@${name}`);
        await rm(target, { recursive: true, force: true });
        if (round % 2 === 0) await writeFile(target, 'x'.repeat(8));
        else {
          await mkdir(target);
          await writeFile(path.join(target, 'inner'), 'y');
        }
      }
    }
  })();
  try {
    for (let scan = 0; scan < 400; scan += 1) {
      const bytes = await measureDirectoryBytes(root, { mode: 'live' });
      expect(bytes).toBeGreaterThanOrEqual(4);
    }
  } finally {
    churning = false;
    await flipping;
  }
});
