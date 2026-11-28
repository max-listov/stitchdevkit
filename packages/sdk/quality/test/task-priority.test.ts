import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { TaskPrioritySchema } from '../src/task-priority.ts';

const tempRoot = temporaryRoots();

function task(priority: string, status = 'inbox'): string {
  return `---\ntitle: Example task\nstatus: ${status}\ncreated: 2026-09-01 12:00 +07:00\nupdated: 2026-09-01 12:00 +07:00\npriority: ${priority}\n---\n\nBody.\n`;
}

async function backlog(stage: string, text: string) {
  const root = await tempRoot('task-priority-');
  const folder = path.join(root, 'docs/backlog', stage);
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, '2026-09-01-example.md');
  await writeFile(file, text);
  const report = await inspectBacklogContract({ root });
  const named = (
    list: readonly { reason: string; token: string; repairable: boolean }[],
  ) => list.filter((finding) => finding.reason === 'priority-outside-vocabulary');
  return {
    findings: named(report.findings),
    unsettleable: named(report.unsettleable),
    repaired: report.repairs.get(path.relative(root, file)) ?? null,
  };
}

describe('priority is one word from the fleet vocabulary', () => {
  test('the vocabulary is high, normal and low, and nothing else', () => {
    expect(TaskPrioritySchema.options).toEqual(['high', 'normal', 'low']);
    expect(TaskPrioritySchema.safeParse('P1').success).toBe(false);
  });

  test('an open task with a vocabulary word is clean', async () => {
    for (const word of ['high', 'normal', 'low']) {
      const result = await backlog('inbox', task(word));
      expect(result.findings).toEqual([]);
      expect(result.repaired).toBeNull();
    }
    /* Quoted is the same word; only the redundant-quotes lane has an opinion. */
    expect((await backlog('inbox', task('"high"'))).findings).toEqual([]);
  });

  test('P1, P2 and P3 in an open task are refused and replaced by --write', async () => {
    const spellings: [string, string][] = [
      ['P1', 'high'],
      ['P2', 'normal'],
      ['P3', 'low'],
    ];
    for (const [written, meant] of spellings) {
      const result = await backlog('in-progress', task(written, 'in-progress'));
      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]).toMatchObject({ token: written, repairable: true });
      expect(result.repaired).toContain(`\npriority: ${meant}\n`);
      expect(result.repaired).not.toContain(`priority: ${written}`);
    }
  });

  test('a word with no known meaning is refused and not guessed', async () => {
    for (const value of ['urgent', 'constructor', '__proto__', 'toString']) {
      const result = await backlog('planned', task(value, 'planned'));
      expect(result.findings[0]).toMatchObject({ token: value, repairable: false });
      expect(result.repaired).toBeNull();
    }
  });

  test('a closed record is named, not refused, and keeps its word', async () => {
    const result = await backlog(
      'done',
      `${task('P1', 'done')}`.replace(
        'updated: 2026-09-01 12:00 +07:00\n',
        'updated: 2026-09-01 12:00 +07:00\ncompleted: 2026-09-01 12:00 +07:00\n',
      ),
    );
    expect(result.findings).toEqual([]);
    expect(result.unsettleable).toHaveLength(1);
    expect(result.repaired ?? '').not.toContain('priority: high');
  });
});
