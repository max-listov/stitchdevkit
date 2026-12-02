import { expect, test } from 'bun:test';
import { chmod, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ensureCandidateWorktree } from '../scripts/release-transaction/candidate-workspace.ts';
import { createTransactionContext } from '../scripts/release-transaction/context.ts';
import { runCanonicalRelease } from '../scripts/release-transaction/engine.ts';
import { runGates } from '../scripts/release-transaction/gate-run.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/*
 * A release transaction started from a root shell with a private umask (such as 0077) passes that
 * umask through `git clone` and `runuser -u <gateUser>` (`git checkout`, `bun install`,
 * `release:smoke` and `pack-release`). Under 0077, `git checkout` checks out index-executable
 * files as 0700 and regular files as 0600, failing the packed bin contract on a healthy candidate.
 * The candidate workspace, gate commands and canonical release must run under umask 022 and
 * restore the caller's umask when done.
 */

const tempRoot = temporaryRoots();

async function withUmask<T>(mask: number, action: () => Promise<T>): Promise<T> {
  const previous = process.umask(mask);
  try {
    return await action();
  } finally {
    process.umask(previous);
  }
}

async function childUmask(cwd: string): Promise<string> {
  return await requireProcess(
    [process.execPath, '-e', 'console.log(process.umask().toString(8))'],
    cwd,
  );
}

async function fixtureWithExecutable() {
  const fixture = await transactionFixture();
  await withUmask(0o022, async () => {
    await writeFile(path.join(fixture.repository, 'tool.sh'), '#!/bin/sh\nexit 0\n');
    await chmod(path.join(fixture.repository, 'tool.sh'), 0o755);
    await writeFile(path.join(fixture.repository, 'plain.txt'), 'committed\n');
    await chmod(path.join(fixture.repository, 'plain.txt'), 0o644);
    await requireProcess(
      ['git', 'add', '--', 'tool.sh', 'plain.txt'],
      fixture.repository,
    );
    await requireProcess(['git', 'commit', '--amend', '--no-edit'], fixture.repository);
  });
  const candidateSha = await requireProcess(
    ['git', 'rev-parse', 'HEAD'],
    fixture.repository,
  );
  return {
    ...fixture,
    profile: { ...fixture.profile, candidateSha },
  };
}

test('candidate workspace checked out under umask 0077 has 755 on executables and directories and 644 on others', async () => {
  const fixture = await fixtureWithExecutable();
  const tx = createTransactionContext(fixture.profile, fixture.environment);
  await mkdir(tx.root, { recursive: true });

  const workspace = await withUmask(0o077, async () => {
    const root = await ensureCandidateWorktree(tx);
    expect(process.umask()).toBe(0o077);
    return root;
  });

  expect((await stat(path.join(workspace, 'tool.sh'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(workspace, 'plain.txt'))).mode & 0o777).toBe(0o644);
  expect((await stat(path.join(workspace, 'packages/a/a.ts'))).mode & 0o777).toBe(0o644);
  expect((await stat(path.join(workspace, 'packages'))).mode & 0o777).toBe(0o755);
  expect((await stat(workspace)).mode & 0o777).toBe(0o755);
}, 60_000);

test('canonical release under umask 0077 checks out 755/644 workspace and runs gates, smoke and pack under umask 022', async () => {
  const fixture = await fixtureWithExecutable();
  const observed: Record<string, string> = {};
  let workspaceFromGates = '';

  fixture.behaviour.gates = async (workspace) => {
    workspaceFromGates = workspace;
    observed.gates = await childUmask(workspace);
  };
  fixture.behaviour.smoke = async () => {
    observed.smoke = await childUmask(fixture.repository);
  };
  const baseHost = fixture.environment.host;
  const environment = {
    ...fixture.environment,
    host: async (input: Parameters<typeof baseHost>[0]) => {
      if (input.argv[0] === 'bun' && input.argv[1] === 'scripts/pack-release.ts') {
        observed.pack = await childUmask(input.cwd);
      }
      return await baseHost(input);
    },
  };

  await withUmask(0o077, async () => {
    /* Negative control: outside the release transaction, a child inherits the caller's 0077 umask. */
    expect(await childUmask(fixture.repository)).toBe('77');

    const outcome = await runCanonicalRelease(fixture.profile, environment);
    expect(process.umask()).toBe(0o077);
    expect(outcome.status).toBe('release-verified');
  });

  expect(workspaceFromGates).not.toBe('');
  expect((await stat(path.join(workspaceFromGates, 'tool.sh'))).mode & 0o777).toBe(0o755);
  expect((await stat(path.join(workspaceFromGates, 'plain.txt'))).mode & 0o777).toBe(
    0o644,
  );
  expect(observed).toEqual({ gates: '22', smoke: '22', pack: '22' });
}, 60_000);

test('runGates runs every gate command under umask 022 and restores caller umask 0077', async () => {
  const fixture = await transactionFixture();
  const workspace = await tempRoot('release-gates-umask-workspace-');
  const logs = await tempRoot('release-gates-umask-logs-');
  const seen = new Map<string, string>();

  const tx = createTransactionContext(fixture.profile, {
    ...fixture.environment,
    host: async (input) => {
      seen.set(input.argv.join(' '), await childUmask(workspace));
      return '→ gate budget: selective 1.0 s / 300 s';
    },
  });

  await withUmask(0o077, async () => {
    expect(await childUmask(workspace)).toBe('77');
    await runGates(tx, workspace, logs);
    expect(process.umask()).toBe(0o077);
  });

  expect(Object.fromEntries(seen)).toEqual({
    'bun install --frozen-lockfile': '22',
    'bun run gates': '22',
    'bun run release:smoke': '22',
  });
}, 60_000);
