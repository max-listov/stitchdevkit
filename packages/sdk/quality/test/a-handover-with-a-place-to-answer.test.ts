import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import {
  handoffReferenceOf,
  participantsOf,
  replyTarget,
  unanswerableHandovers,
} from '../src/backlog-contract-journal.ts';

const tempRoot = temporaryRoots();

const HANDED_OVER_WITH_ADDRESS = `---
title: Answerable
description: d
type: task
status: inbox
created: 2026-09-15 08:33 +07:00
updated: 2026-09-15 08:34 +07:00
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5
    address: peer:one
    at: 2026-09-15 08:33 +07:00
  - role: handed-over
    harness: "Claude Code"
    model: "Opus 5"
    address: "peer:one"
    at: 2026-09-15 08:34 +07:00
---

## Why

x
`;

const HANDED_OVER_WITH_TITLE = HANDED_OVER_WITH_ADDRESS.replace(
  '    address: "peer:one"\n    at: 2026-09-15 08:34',
  '    title: "peer:one"\n    at: 2026-09-15 08:34',
).replace('title: Answerable', 'title: Unanswerable');

describe('a handover has a place to answer', () => {
  test('the entry that hands work over is read with its identity fields', () => {
    const entries = participantsOf(
      HANDED_OVER_WITH_ADDRESS.slice(4, HANDED_OVER_WITH_ADDRESS.indexOf('\n---\n', 4)),
    );
    expect(entries.map((entry) => [entry.role, entry.address, entry.title])).toEqual([
      ['authored', 'peer:one', ''],
      ['handed-over', 'peer:one', ''],
    ]);
  });

  test('a title on the handover entry is named; an address is not', () => {
    const frontmatter = (source: string): string =>
      source.slice(4, source.indexOf('\n---\n', 4));
    expect(
      unanswerableHandovers(participantsOf(frontmatter(HANDED_OVER_WITH_ADDRESS))),
    ).toEqual([]);
    expect(
      unanswerableHandovers(participantsOf(frontmatter(HANDED_OVER_WITH_TITLE))),
    ).toEqual([{ role: 'handed-over', title: 'peer:one' }]);
  });

  test('a title on any other role is nobody else here to answer, so it stands', () => {
    /*
     * `title` is the right field for an executor with no address — a desktop task, a
     * session in a system with no routing. What makes it wrong on a handover is that
     * the handover entry is the return address.
     */
    expect(
      unanswerableHandovers([
        { role: 'implemented', address: '', title: 'Desk - Reports' },
        { role: 'authored', address: '', title: 'Desk - Reports' },
      ]),
    ).toEqual([]);
  });

  async function backlog(): Promise<string> {
    const root = await tempRoot('devkit-handover-');
    await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/backlog/inbox/2026-09-15-answerable.md'),
      HANDED_OVER_WITH_ADDRESS,
    );
    await writeFile(
      path.join(root, 'docs/backlog/inbox/2026-09-15-unanswerable.md'),
      HANDED_OVER_WITH_TITLE,
    );
    return root;
  }

  test('the contract names it on the line the field sits on, and offers no repair', async () => {
    const root = await backlog();
    const report = await inspectBacklogContract({
      root,
      handoverAddressSince: '2026-09-15 08:00 +07:00',
    });
    const handover = report.findings.filter(
      (finding) => finding.reason === 'unanswerable-handover',
    );
    expect(handover).toHaveLength(1);
    expect(handover[0]?.file).toBe('docs/backlog/inbox/2026-09-15-unanswerable.md');
    expect(handover[0]?.repairable).toBe(false);
    /* The line of the offending field, not the line of the document. */
    const lines = HANDED_OVER_WITH_TITLE.split('\n');
    expect(lines[(handover[0]?.line ?? 1) - 1]?.trim()).toBe('title: "peer:one"');
    expect(handover[0]?.hint).toMatch(/nowhere to send the result/);
  });

  test('a record written before the threshold is named, not counted', async () => {
    /*
     * The record predates the rule by an hour and a half, and there is nothing
     * to repair: the sender's address is a fact this side must not invent, and a
     * closed record is immutable besides. Counted, a backlog that ever handed
     * over without an address is red forever — and a gate that is red forever
     * teaches people not to read it.
     */
    const report = await inspectBacklogContract({
      root: await backlog(),
      handoverAddressSince: '2026-09-15 10:00 +07:00',
    });
    expect(
      report.findings.filter((finding) => finding.reason === 'unanswerable-handover'),
    ).toEqual([]);
    const noted = report.unsettleable.filter(
      (finding) => finding.reason === 'unanswerable-handover',
    );
    expect(noted).toHaveLength(1);
    expect(noted[0]?.file).toBe('docs/backlog/inbox/2026-09-15-unanswerable.md');
    expect(noted[0]?.hint).toMatch(/predates this repository's threshold/);
  });

  test('a repository that declared no threshold is not failed by history it cannot fix', async () => {
    const report = await inspectBacklogContract({ root: await backlog() });
    expect(
      report.findings.filter((finding) => finding.reason === 'unanswerable-handover'),
    ).toEqual([]);
    expect(
      report.unsettleable.filter((finding) => finding.reason === 'unanswerable-handover'),
    ).toHaveLength(1);
  });
});

describe('who the result goes to', () => {
  const frontmatter = (source: string): string =>
    source.slice(4, source.indexOf('\n---\n', 4));

  test('the handover entry decides, and it is the one with the address', () => {
    expect(replyTarget(participantsOf(frontmatter(HANDED_OVER_WITH_ADDRESS)))).toEqual({
      status: 'address',
      role: 'handed-over',
      address: 'peer:one',
    });
  });

  test('a title is refused, and the address elsewhere is shown rather than taken', () => {
    const answer = replyTarget(participantsOf(frontmatter(HANDED_OVER_WITH_TITLE)));
    expect(answer.status).toBe('refused');
    expect(answer).toMatchObject({
      candidate: { role: 'authored', address: 'peer:one' },
    });
    if (answer.status === 'refused')
      expect(answer.reason).toMatch(/not a place to answer/);
  });

  test('the author answers when nobody handed it over, and silence is named', () => {
    expect(
      replyTarget([
        {
          role: 'authored',
          who: '',
          harness: '',
          model: '',
          name: '',
          at: '',
          address: 'peer:two',
          title: '',
          project: '',
        },
      ]),
    ).toEqual({ status: 'address', role: 'authored', address: 'peer:two' });
    expect(replyTarget([])).toEqual({
      status: 'refused',
      reason: 'the task carries no participants journal',
    });
    expect(
      replyTarget([
        {
          role: 'implemented',
          who: '',
          harness: '',
          model: '',
          name: '',
          at: '',
          address: 'peer:three',
          title: '',
          project: '',
        },
      ]),
    ).toEqual({
      status: 'refused',
      reason: 'no handed-over or authored entry carries an address',
    });
  });

  test('a later handover wins over an earlier one', () => {
    /* A task can change hands twice; the result goes to whoever holds it now. */
    expect(
      replyTarget([
        {
          role: 'handed-over',
          who: '',
          harness: '',
          model: '',
          name: '',
          at: '',
          address: 'peer:one',
          title: '',
          project: '',
        },
        {
          role: 'handed-over',
          who: '',
          harness: '',
          model: '',
          name: '',
          at: '',
          address: 'peer:two',
          title: '',
          project: '',
        },
      ]),
    ).toEqual({ status: 'address', role: 'handed-over', address: 'peer:two' });
  });

  test('native handoff identity is a typed return route; a partial or malformed identity is refused', async () => {
    const reference = {
      workItemId: '00000000-0000-4000-8000-000000000001',
      handoffId: '00000000-0000-4000-8000-000000000002',
    };
    const source = HANDED_OVER_WITH_TITLE.replace(
      '\n---\n\n## Why',
      `\nworkItemId: ${reference.workItemId}\nhandoffId: ${reference.handoffId}\n---\n\n## Why`,
    );
    const header = frontmatter(source);
    expect(handoffReferenceOf(header)).toEqual(reference);
    const entries = participantsOf(header);
    expect(unanswerableHandovers(entries, handoffReferenceOf(header))).toEqual([]);
    expect(replyTarget(entries, handoffReferenceOf(header))).toEqual({
      status: 'native-handoff',
      role: 'handed-over',
      ...reference,
    });
    expect(handoffReferenceOf(`workItemId: ${reference.workItemId}`)).toBeUndefined();
    expect(
      handoffReferenceOf(`workItemId: invalid\nhandoffId: ${reference.handoffId}`),
    ).toBeUndefined();
    const root = await tempRoot('native-handoff-');
    await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
    await writeFile(path.join(root, 'docs/backlog/inbox/2026-09-15-native.md'), source);
    expect(
      (
        await inspectBacklogContract({
          root,
          handoverAddressSince: '2026-09-15 08:00 +07:00',
        })
      ).findings.filter((finding) => finding.reason === 'unanswerable-handover'),
    ).toEqual([]);
    const file = path.join(root, 'docs/backlog/inbox/2026-09-15-native.md');
    const { exitCode: code, stdout } = await runProcess(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../src/semantic-cli.ts'),
        'reply-to',
        file,
      ],
      process.cwd(),
      { exact: true },
    );
    expect(code).toBe(0);
    expect(stdout).toBe(
      `${JSON.stringify({ status: 'native-handoff', role: 'handed-over', ...reference })}\n`,
    );
    await writeFile(
      file,
      source.replace(`handoffId: ${reference.handoffId}`, 'handoffId: invalid'),
    );
    const { exitCode: negativeCode, stderr: refusal } = await runProcess(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../src/semantic-cli.ts'),
        'reply-to',
        file,
      ],
      process.cwd(),
    );
    expect(negativeCode).toBe(2);
    expect(refusal).toContain('reply refused');
  });
});
