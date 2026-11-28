import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ensureCandidateWorktree,
  syncAnnotatedTagToWorkspace,
} from '../scripts/release-transaction/candidate-workspace.ts';
import { createTransactionContext } from '../scripts/release-transaction/context.ts';
import { assertWorkspaceMaintenanceIdle } from '../scripts/release-transaction/workspace-maintenance.ts';
import { linuxTest } from './fixtures/native-required.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import {
  requireProcess,
  spawnUnderTest,
  stopProcessGroup,
} from './fixtures/run-process.ts';
import { untilRead } from './fixtures/until.ts';

async function looseObjects(
  workspace: string,
  root: string,
  prefix: string,
): Promise<void> {
  await mkdir(root, { recursive: true });
  const selected: Array<{ i: number; bytes: string }> = [];
  // Git 2.43's gc.auto samples objects/17. Guarantee the threshold instead of relying on random hashes.
  for (let i = 0; selected.length < 4; i++) {
    const bytes = `${prefix}: ${i}\n`;
    const oid = createHash('sha1')
      .update(`blob ${Buffer.byteLength(bytes)}\0${bytes}`)
      .digest('hex');
    if (oid.startsWith('17')) selected.push({ i, bytes });
  }
  const files = await Promise.all(
    selected.map(async ({ i, bytes }) => {
      const file = path.join(root, `${prefix}-${i}`);
      await writeFile(file, bytes);
      return file;
    }),
  );
  await requireProcess(['git', 'hash-object', '-w', '--stdin-paths'], workspace, {
    stdin: new TextEncoder().encode(`${files.join('\n')}\n`),
  });
  expect(
    (await requireProcess(['git', 'count-objects'], workspace)).startsWith('0 '),
  ).toBe(false);
}

async function ready(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        // sleeps: deadline for the native Git hook handshake; data resolves it immediately.
        timer = setTimeout(
          () => reject(new Error('native GC hook did not start')),
          5_000,
        );
      }),
    ]);
    expect(new TextDecoder().decode(value.value)).toContain('gc-ready');
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

test('automatic maintenance is disabled before repeated and resumed tag handoffs, only in the clone', async () => {
  const fixture = await transactionFixture();
  const tx = createTransactionContext(fixture.profile, fixture.environment);
  const workspace = await ensureCandidateWorktree(tx);
  const git = (...args: string[]) => requireProcess(['git', ...args], workspace);
  expect(await git('config', '--local', 'gc.auto')).toBe('0');
  expect(await git('config', '--local', 'maintenance.auto')).toBe('false');
  const primaryConfig = await readFile(
    path.join(fixture.repository, '.git/config'),
    'utf8',
  );
  await requireProcess(
    ['git', 'tag', '-a', 'v1.2.3', '-m', 'fixture'],
    fixture.repository,
  );
  const object = await requireProcess(['git', 'rev-parse', 'v1.2.3'], fixture.repository);
  const marker = path.join(tx.root, 'gc-ran');
  const hook = path.join(workspace, '.git/hooks/pre-auto-gc');
  await writeFile(hook, `#!/bin/sh\nprintf triggered > '${marker}'\n`);
  await chmod(hook, 0o755);
  await looseObjects(workspace, path.join(tx.root, 'inputs'), 'baseline');
  await git('config', 'gc.auto', '1');
  await git('config', 'gc.autoDetach', 'false');
  await git('config', 'maintenance.auto', 'true');
  // Positive control: identical unguarded native fetch really starts automatic GC.
  await git(
    'fetch',
    '--no-tags',
    fixture.repository,
    '+refs/tags/v1.2.3:refs/tags/v1.2.3',
  );
  expect(await readFile(marker, 'utf8')).toBe('triggered');
  await rm(marker);
  await looseObjects(workspace, path.join(tx.root, 'inputs'), 'guarded');
  await ensureCandidateWorktree(tx);
  await syncAnnotatedTagToWorkspace(tx, workspace, object);
  await syncAnnotatedTagToWorkspace(tx, workspace, object);
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(await git('rev-parse', 'v1.2.3^{}')).toBe(fixture.profile.candidateSha);
  expect(await readFile(path.join(fixture.repository, '.git/config'), 'utf8')).toBe(
    primaryConfig,
  );
  expect(
    fixture.commands.filter((command) => command.includes('fetch --no-auto-maintenance')),
  ).toHaveLength(2);
}, 20_000);

linuxTest(
  'a read-only Git process mentioning gc is not maintenance',
  async () => {
    const fixture = await transactionFixture();
    const tx = createTransactionContext(fixture.profile, fixture.environment);
    const workspace = await ensureCandidateWorktree(tx);
    const child = spawnUnderTest(
      ['git', '-c', 'alias.example=gc', 'log', '--stdin', '--grep', 'gc', 'HEAD'],
      { cwd: workspace, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      await untilRead(
        () => readFile(`/proc/${child.pid}/cmdline`, 'utf8'),
        (argv) => argv.includes('\0log\0'),
        5_000,
        'native Git log starts and waits for stdin',
      );
      await expect(assertWorkspaceMaintenanceIdle(workspace)).resolves.toBeUndefined();
      expect(child.exitCode).toBeNull();
      child.stdin.end();
      expect(await child.exited).toBe(0);
    } finally {
      await stopProcessGroup(child);
    }
  },
  20_000,
);

linuxTest(
  'a real in-flight GC refuses resume before ownership changes, including its hook/lock gap',
  async () => {
    const fixture = await transactionFixture();
    const tx = createTransactionContext(fixture.profile, fixture.environment);
    const workspace = await ensureCandidateWorktree(tx);
    await looseObjects(workspace, path.join(tx.root, 'inputs'), 'in-flight');
    const fifo = path.join(tx.root, 'release-gc');
    await requireProcess(['mkfifo', fifo], tx.root);
    const hook = path.join(workspace, '.git/hooks/pre-auto-gc');
    await writeFile(hook, `#!/bin/sh\nprintf 'gc-ready\\n'\nread token < '${fifo}'\n`);
    await chmod(hook, 0o755);
    const child = spawnUnderTest(
      ['git', '-c', 'gc.auto=1', '-c', 'gc.autoDetach=false', 'gc', '--auto'],
      { cwd: workspace, stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      // Git sends hook stdout to its own stderr.
      await ready(child.stderr);
      const before = fixture.commands.length;
      await expect(ensureCandidateWorktree(tx)).rejects.toThrow(
        'release-workspace-maintenance-active',
      );
      expect(
        fixture.commands
          .slice(before)
          .some((command) => command.startsWith('chown') && command.endsWith(workspace)),
      ).toBe(false);
      await writeFile(fifo, 'release\n');
      expect(await child.exited).toBe(0);
      await expect(assertWorkspaceMaintenanceIdle(workspace)).resolves.toBeUndefined();
    } finally {
      await stopProcessGroup(child);
    }
  },
  20_000,
);
