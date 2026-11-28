import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const CLI = path.resolve(import.meta.dir, '../src/semantic-cli.ts');

const tempRoot = temporaryRoots();

const DECLARATION = {
  schemaVersion: 1,
  identity: { repositoryId: 'example/example-dev', policy: 'own-private' },
};

/**
 * A record with both redundant quotes and a misplaced completion field. The
 * explicit archive write repairs both; a normal check names them without
 * requiring or changing immutable history.
 */
const LAYERED = `---
title: "An example"
description: "A task whose quotes hide the order of its fields"
status: done
created: 2026-09-15 08:33 +07:00
updated: 2026-09-15 10:49 +07:00
participants:
  - role: authored
    harness: "Claude Code"
    model: "Opus 5"
    address: "dev:example"
    at: 2026-09-15 08:33 +07:00
tags: [example]
completed: 2026-09-15 10:49 +07:00
---

## Why

x

## What was done

- [x] x
`;

async function backlog(): Promise<string> {
  const root = await tempRoot('converge-');
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(DECLARATION, null, 2)}\n`,
  );
  await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
  await writeFile(path.join(root, 'docs/backlog/done/2026-09-15-example.md'), LAYERED);
  return root;
}

async function run(root: string, args: readonly string[]) {
  const { exitCode: code, stdout } = await runProcess(
    ['bun', CLI, 'backlog', '.', ...args],
    root,
  );
  return { code, stdout };
}

describe('a write that finishes what it started', () => {
  test('one command converges, and does not call a red result repaired', async () => {
    /*
     * The failure this replaces: the command printed "N findings — N repaired by
     * --write" and exited 1, and running the very same command again repaired the
     * rest and went green. Read once, that line says the work is done while the
     * gate is red — and in CI it is a refusal printed under the word "repaired".
     */
    const root = await backlog();
    const first = await run(root, [
      '--write',
      '--write-stages',
      'inbox,planned,in-progress,icebox,done',
    ]);
    expect(first.stdout).toContain('✅');
    expect(first.code).toBe(0);
    /* Header order is evaluated after quote normalization, in the same pass. */
    expect(first.stdout.split('repaired docs/backlog/done/').length - 1).toBe(1);

    /* And the second run has nothing left to do, which is what converged means. */
    const again = await run(root, [
      '--write',
      '--write-stages',
      'inbox,planned,in-progress,icebox,done',
    ]);
    expect(again.code).toBe(0);
    expect(again.stdout).not.toContain('repaired docs/backlog/done/');

    const written = await readFile(
      path.join(root, 'docs/backlog/done/2026-09-15-example.md'),
      'utf8',
    );
    const header = written.split('\n').slice(1, written.split('\n').indexOf('---', 1));
    const keys = header
      .map((line) => /^([A-Za-z][\w-]*):/.exec(line)?.[1])
      .filter((key): key is string => key !== undefined);
    expect(keys).toEqual([
      'title',
      'description',
      'status',
      'created',
      'updated',
      'completed',
      'participants',
      'tags',
    ]);
    expect(written).not.toContain('"Claude Code"');
  });

  test('a check without --write still reports rather than repairs', async () => {
    const root = await backlog();
    const checked = await run(root, []);
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain('not settleable:');
    /* Immutable presentation findings are visible; no file may be touched. */
    expect(checked.stdout).not.toContain('repaired docs/');
    const untouched = await readFile(
      path.join(root, 'docs/backlog/done/2026-09-15-example.md'),
      'utf8',
    );
    expect(untouched).toBe(LAYERED);
  });
});
