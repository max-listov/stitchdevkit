import { describe, expect, test } from 'bun:test';
import { chmod, lstat, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { inspectBacklogContract } from '../src/backlog-contract.ts';
import { appendParticipant } from '../src/document-participants.ts';
import {
  declaredHeaderOrder,
  documentStamp,
  type StampableField,
  stampDocument,
  stampFrontmatter,
} from '../src/document-stamp.ts';
import { zoneOffset } from '../src/document-time.ts';
import { ownerEnvironment } from './fixtures/owner-zone.ts';

const environment = await ownerEnvironment();

const tempRoot = temporaryRoots();

async function journalled(root: string, mode: number): Promise<string> {
  const file = path.join(root, `journal-${mode.toString(8)}.md`);
  if (!(await Bun.file(file).exists())) {
    await writeFile(file, JOURNALLED);
    await chmod(file, mode);
  }
  return file;
}

async function scratch(): Promise<string> {
  const root = await tempRoot('stamp-');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'example/test', project: 'test', policy: 'own-private' },
    }),
  );
  return root;
}

const DOCUMENT = `---
title: A task
status: in-progress
created: 2026-09-15 08:33 +07:00
updated: 2026-09-15 10:49 +07:00
---

## Why

The previous mark was updated: 2026-09-15 10:49 +07:00, and it is a quotation.
`;

describe('the shape of the number', () => {
  test('is the given zone, with a colon in the offset', () => {
    /* 04:32 UTC is 11:32 in the given zone; both halves of the answer matter. */
    expect(documentStamp(new Date('2026-09-15T04:32:10Z'), 'Asia/Novosibirsk')).toBe(
      '2026-09-15 11:32 +07:00',
    );
  });

  test('midnight is 00 and not 24', () => {
    expect(documentStamp(new Date('2026-09-14T17:00:30Z'), 'Asia/Novosibirsk')).toBe(
      '2026-09-15 00:00 +07:00',
    );
  });

  test('a zone this runtime cannot read is refused rather than stamped', () => {
    expect(() => documentStamp(new Date('2026-09-15T04:32:10Z'), 'Nowhere/Land')).toThrow(
      /document-stamp-zone-unreadable/,
    );
  });

  test('UTC is the zero offset on every runtime', () => {
    /*
     * Some runtimes name the offset of UTC `GMT+00:00` and others a bare `GMT`; both are
     * the zero offset, and a server whose system zone is UTC stamps with it.
     */
    expect(documentStamp(new Date('2026-09-15T04:32:10Z'), 'UTC')).toBe(
      '2026-09-15 04:32 +00:00',
    );
    expect(zoneOffset('UTC', new Date('2026-09-15T04:32:10Z'))).toEqual({
      offset: '+00:00',
    });
  });
});

describe('what a stamp is allowed to rewrite', () => {
  test('the named field in the header, and the same string in the body never', () => {
    const next = stampFrontmatter({
      source: DOCUMENT,
      fields: ['updated'],
      stamp: '2026-09-15 11:32 +07:00',
    });
    expect(next).toContain('updated: 2026-09-15 11:32 +07:00');
    expect(next).toContain('The previous mark was updated: 2026-09-15 10:49 +07:00');
    expect(next).toContain('created: 2026-09-15 08:33 +07:00');
  });

  test('a field named only in the prose is added to the header, not rewritten there', () => {
    /*
     * The case the header bound actually exists for. When the field is absent from
     * the frontmatter, a search over the whole document finds the sentence that
     * merely mentions it — and then the tool rewrites prose and adds nothing,
     * which is both halves of the failure at once. A document that carries the
     * field in its header hides this, because the header line comes first.
     */
    const quoting = `---
title: A task
status: in-progress
created: 2026-09-15 08:33 +07:00
updated: 2026-09-15 10:49 +07:00
---

A neighbouring task is closed by the line completed: 2026-09-14 19:00 +07:00, and this is a quotation.
`;
    const next = stampFrontmatter({
      source: quoting,
      fields: ['completed'],
      stamp: '2026-09-15 11:32 +07:00',
    });
    expect(next).toContain('completed: 2026-09-14 19:00 +07:00, and this is a quotation');
    const lines = next.split('\n');
    expect(lines.indexOf('completed: 2026-09-15 11:32 +07:00')).toBeLessThan(
      lines.indexOf('---', 1),
    );
  });

  test('a field the document does not carry is added inside the header', () => {
    const next = stampFrontmatter({
      source: DOCUMENT,
      fields: ['updated', 'completed'],
      stamp: '2026-09-15 11:32 +07:00',
    });
    const lines = next.split('\n');
    expect(lines.indexOf('completed: 2026-09-15 11:32 +07:00')).toBeLessThan(
      lines.indexOf('---', 1),
    );
  });

  test('a repeated key is named and refused, because YAML answers with the second', () => {
    const doubled = DOCUMENT.replace(
      'updated: 2026-09-15 10:49 +07:00',
      'updated: 2026-09-15 10:49 +07:00\nupdated: 2026-09-15 09:00 +07:00',
    );
    expect(() =>
      stampFrontmatter({
        source: doubled,
        fields: ['updated'],
        stamp: '2026-09-15 11:32 +07:00',
      }),
    ).toThrow(/repeats-key: updated/);
  });

  test('a document with no header is refused, not stamped in its prose', () => {
    expect(() =>
      stampFrontmatter({
        source: '# plain\n\nupdated: nothing\n',
        fields: ['updated'],
        stamp: '2026-09-15 11:32 +07:00',
      }),
    ).toThrow(/no-frontmatter/);
  });
});

describe('what the write leaves behind', () => {
  test('the file keeps its mode, whatever the umask of the process is', async () => {
    /*
     * The umask is set inside the test because that is the variable that broke it:
     * `writeFile`'s mode is masked by it and `chmod` is not, so the local run
     * passed on 022 and the release gate — another user, another umask — failed on
     * the same code. A test that reads the ambient umask is a test that only fails
     * on somebody else's machine.
     */
    const root = await scratch();
    const previous = process.umask(0o077);
    try {
      for (const mode of [0o640, 0o664]) {
        const file = path.join(root, `task-${mode.toString(8)}.md`);
        await writeFile(file, DOCUMENT);
        await chmod(file, mode);
        await stampDocument({ environment, file, now: new Date('2026-09-15T04:32:10Z') });
        expect((await stat(file)).mode & 0o777).toBe(mode);
        await appendParticipant({
          environment,
          file: await journalled(root, mode),
          fields: { role: 'implemented', name: 'Example Author' },
        });
        expect((await stat(await journalled(root, mode))).mode & 0o777).toBe(mode);
      }
    } finally {
      process.umask(previous);
    }
  });

  test('a symlinked document is followed, so the reader sees the new bytes', async () => {
    const root = await scratch();
    const real = path.join(root, 'task.md');
    const link = path.join(root, 'link.md');
    await writeFile(real, DOCUMENT);
    await symlink(real, link);
    await stampDocument({
      environment,
      file: link,
      now: new Date('2026-09-15T04:32:10Z'),
    });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, 'utf8')).toContain('updated: 2026-09-15 11:32 +07:00');
  });

  test('a missing document is named rather than created', async () => {
    const root = await scratch();
    expect(
      stampDocument({ environment, file: path.join(root, 'nothing.md') }),
    ).rejects.toThrow(/no-such-document/);
  });
});

/**
 * The verb, run the way a caller runs it.
 *
 * Through the command and not the function: the point of moving this into the suite
 * is that every repository stops carrying its own copy, so what has to work is the
 * command line — the switches, the exit code, and the refusal that names the file.
 * Two commands in this family once shipped with no entry point at all, printing
 * nothing and exiting zero, because only the function inside them was ever run.
 */
describe('the verb a repository calls instead of its own copy', () => {
  const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');

  test('stamps updated, and completed when asked', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, DOCUMENT);
    const stamped = await runProcess(
      ['bun', cli, 'stamp', '--completed', file],
      process.cwd(),
      { environmentWith: environment },
    );
    expect(stamped.exitCode).toBe(0);
    expect(stamped.stdout).toContain('updated, completed = ');
    /* The owner file comes from the environment the command line was started with. */
    expect(stamped.stdout).toContain(
      `· Asia/Novosibirsk from owner file ${environment.XDG_CONFIG_HOME}/devkit/owner.json`,
    );
    const written = await readFile(file, 'utf8');
    expect(written).toMatch(/\nupdated: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \+07:00\n/);
    expect(written).toMatch(/\ncompleted: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \+07:00\n/);
  });

  test('a refused document is named on stderr and the exit code says so', async () => {
    const root = await scratch();
    const good = path.join(root, 'good.md');
    const broken = path.join(root, 'broken.md');
    await writeFile(good, DOCUMENT);
    await writeFile(
      broken,
      DOCUMENT.replace(
        'updated: 2026-09-15 10:49 +07:00',
        'updated: 2026-09-15 10:49 +07:00\nupdated: 2026-09-15 09:00 +07:00',
      ),
    );
    const { exitCode: code, stderr: errors } = await runProcess(
      ['bun', cli, 'stamp', broken, good],
      process.cwd(),
      { environmentWith: environment },
    );
    expect(code).toBe(1);
    expect(errors).toContain('broken.md');
    expect(errors).toContain('repeats-key');
    /* The pass continues: a refusal on one document is about that document. */
    expect(await readFile(good, 'utf8')).toContain('+07:00');
    expect(await readFile(broken, 'utf8')).toContain('updated: 2026-09-15 09:00 +07:00');
  });

  test('no document is a usage error, not a silent success', async () => {
    const usage = await runProcess(['bun', cli, 'stamp'], process.cwd());
    expect(usage.exitCode).toBe(2);
    expect(usage.stderr).toContain('devkit-quality stamp');
  });

  test('stamp --help prints participant flags on stdout and exits 0', async () => {
    const help = await runProcess(['bun', cli, 'stamp', '--help'], process.cwd());
    expect(help.exitCode).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('--participant <fields>');
    expect(help.stdout).toContain('--participant-policy <policy>');
  });
});

const JOURNALLED = `---
title: A task with a journal
status: in-progress
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5
    address: node-b:workspace
    at: 2026-09-15 08:33 +07:00
tags: [one]
updated: 2026-09-15 10:49 +07:00
---

Body.
`;

describe('the journal row nobody types by hand', () => {
  test('appends after the last entry and before the next field', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, JOURNALLED);
    const written = await appendParticipant({
      environment,
      file,
      fields: {
        role: 'implemented',
        harness: 'Claude Code',
        model: 'Example model',
        address: 'node-a:devkit',
        title: 'Example session',
      },
      now: new Date('2026-09-15T06:43:10Z'),
    });
    expect(written.at).toBe('2026-09-15 13:43 +07:00');
    const lines = (await readFile(file, 'utf8')).split('\n');
    const entry = lines.indexOf('  - role: implemented');
    expect(entry).toBeGreaterThan(lines.indexOf('    at: 2026-09-15 08:33 +07:00'));
    expect(entry).toBeLessThan(lines.indexOf('tags: [one]'));
    expect(lines[entry + 5]).toBe('    project: test');
    expect(lines[entry + 6]).toBe('    at: 2026-09-15 13:43 +07:00');
  });

  test('a later field with indented lines of its own does not swallow the row', async () => {
    /*
     * The case the journal's end has to be *read* for. A header where something
     * after `participants` is itself indented — a block scalar, a nested map —
     * looks like more of the journal to anything that just scans for indentation,
     * and the row lands at the bottom of the header, inside somebody else's field.
     * The simpler fixture cannot tell the two implementations apart, because
     * nothing follows its journal but a flat field.
     */
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(
      file,
      JOURNALLED.replace(
        'tags: [one]',
        ['acceptance:', '  - first', '  - second', 'tags: [one]'].join('\n'),
      ),
    );
    await appendParticipant({
      environment,
      file,
      fields: { role: 'implemented', name: 'Example Author' },
      now: new Date('2026-09-15T06:43:10Z'),
    });
    const lines = (await readFile(file, 'utf8')).split('\n');
    expect(lines.indexOf('  - role: implemented')).toBeLessThan(
      lines.indexOf('acceptance:'),
    );
  });

  test('a document with no journal is given one rather than refused', async () => {
    /*
     * This refusal was the hole. Reshaping somebody's journal is a change to the
     * document, and it is still refused below — but OPENING a journal where there is
     * none is not reshaping, and refusing it meant the first row of every new task
     * was typed by hand from memory. Three such numbers in one session, the last
     * five minutes off.
     */
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, DOCUMENT);
    const written = await appendParticipant({
      environment,
      file,
      fields: { role: 'implemented', name: 'Example Author' },
      now: new Date('2026-09-15T09:22:00Z'),
    });
    expect(written.at).toBe('2026-09-15 16:22 +07:00');
    const source = await readFile(file, 'utf8');
    expect(source).toContain('participants:');
    expect(source).toContain('    at: 2026-09-15 16:22 +07:00');
    /* And the prose below the header is untouched, journal or no journal. */
    expect(source).toContain(
      'The previous mark was updated: 2026-09-15 10:49 +07:00, and it is a quotation.',
    );
  });

  test('an empty list on the key is refused, not appended under', async () => {
    /*
     * `participants: []` is what a fresh task file carries, and appending block
     * rows under it makes a document no YAML reader accepts — the key holds a list
     * and then holds entries. The tool produced exactly that on the first real
     * file it was handed.
     */
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(
      file,
      JOURNALLED.replace(/participants:\n(?: {2}.*\n| {4}.*\n)+/, 'participants: []\n'),
    );
    expect(
      appendParticipant({ environment, file, fields: { role: 'authored' } }),
    ).rejects.toThrow(/holds-a-value/);
  });

  test('a flow-form journal is refused rather than reshaped', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(
      file,
      JOURNALLED.replace(
        / {2}- role: authored\n(?: {4}.*\n)+/,
        '  - {role: authored, address: node-b:workspace, at: 2026-09-15 08:33 +07:00}\n',
      ),
    );
    expect(
      appendParticipant({ environment, file, fields: { role: 'implemented' } }),
    ).rejects.toThrow(/flow-form/);
  });

  test('a row without a role, or with a field this corpus does not use, is refused', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, JOURNALLED);
    expect(
      appendParticipant({ environment, file, fields: { address: 'x' } }),
    ).rejects.toThrow(/role-required/);
    expect(
      appendParticipant({
        environment,
        file,
        fields: { role: 'implemented', who: 'somebody' },
      }),
    ).rejects.toThrow(/field-unknown: who/);
  });

  test('through the command, with the time it read', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, JOURNALLED);
    const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
    const stamped = await runProcess(
      ['bun', cli, 'stamp', '--participant', 'role=validated,name=Example Author', file],
      process.cwd(),
      { environmentWith: environment },
    );
    expect(stamped.exitCode).toBe(0);
    expect(stamped.stdout).toContain('participant at ');
    expect(await readFile(file, 'utf8')).toMatch(
      /- role: validated\n {4}name: Example Author\n {4}at: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \+07:00\n/,
    );
  });
});

describe('a field the header does not carry yet', () => {
  const WITH_JOURNAL = `---
title: A task
description: d
status: done
created: 2026-09-15 08:33 +07:00
updated: 2026-09-15 10:49 +07:00
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5
    address: dev:example
    at: 2026-09-15 08:33 +07:00
tags: [one]
---

## Why

x
`;

  function header(source: string): string[] {
    const lines = source.split('\n');
    return lines.slice(1, lines.indexOf('---', 1));
  }

  function keys(source: string): string[] {
    return header(source)
      .map((line) => /^([A-Za-z][\w-]*):/.exec(line)?.[1])
      .filter((key): key is string => key !== undefined);
  }

  test('lands where the declared order expects it, not before the closing marker', () => {
    /*
     * Appended last it was always wrong: the suite's own backlog checker reads
     * the declared order, so closing a task with this tool earned a `field-order`
     * finding from the same release — ten of eleven findings measured at one
     * consumer were headers this tool had just written.
     */
    const stamped = stampFrontmatter({
      source: WITH_JOURNAL,
      fields: ['updated', 'completed'],
      stamp: '2026-09-15 15:08 +07:00',
      fieldOrder: [
        'title',
        'description',
        'status',
        'created',
        'updated',
        'completed',
        'participants',
        'tags',
      ],
    });
    expect(keys(stamped)).toEqual([
      'title',
      'description',
      'status',
      'created',
      'updated',
      'completed',
      'participants',
      'tags',
    ]);
    expect(header(stamped)[5]).toBe('completed: 2026-09-15 15:08 +07:00');
  });

  test('a field whose anchor is a journal lands after the journal, not inside it', () => {
    /*
     * The anchor is often `participants`, whose rows are indented under its key.
     * Placed between the key and its first row the header stops parsing, which is
     * a worse document than the wrong order this fixes.
     */
    const stamped = stampFrontmatter({
      source: WITH_JOURNAL,
      fields: ['completed'],
      stamp: '2026-09-15 15:08 +07:00',
      fieldOrder: ['title', 'participants', 'completed', 'tags'],
    });
    const lines = header(stamped);
    expect(lines[lines.indexOf('completed: 2026-09-15 15:08 +07:00') - 1]).toBe(
      '    at: 2026-09-15 08:33 +07:00',
    );
    expect(keys(stamped)).toEqual([
      'title',
      'description',
      'status',
      'created',
      'updated',
      'participants',
      'completed',
      'tags',
    ]);
  });

  test('with no declared order the suite order decides, and it is not the end', () => {
    const stamped = stampFrontmatter({
      source: WITH_JOURNAL,
      fields: ['completed'],
      stamp: '2026-09-15 15:08 +07:00',
    });
    /* The suite declares `completed` between `updated` and `participants`. */
    expect(keys(stamped)).toEqual([
      'title',
      'description',
      'status',
      'created',
      'updated',
      'completed',
      'participants',
      'tags',
    ]);
  });

  test('a field nobody declared goes last rather than somewhere invented', () => {
    const stamped = stampFrontmatter({
      source: WITH_JOURNAL,
      fields: ['completed'],
      stamp: '2026-09-15 15:08 +07:00',
      fieldOrder: ['title', 'status'],
    });
    expect(keys(stamped).at(-1)).toBe('completed');
  });

  test('a field already present is rewritten where it stands', () => {
    const stamped = stampFrontmatter({
      source: WITH_JOURNAL,
      fields: ['updated'],
      stamp: '2026-09-15 15:08 +07:00',
      fieldOrder: ['updated', 'title', 'description', 'status', 'created'],
    });
    /* The order is not this tool's to change; only the number is. */
    expect(keys(stamped)).toEqual([
      'title',
      'description',
      'status',
      'created',
      'updated',
      'participants',
      'tags',
    ]);
    expect(header(stamped)[4]).toBe('updated: 2026-09-15 15:08 +07:00');
  });

  test('a header stamped in a repository with a field of its own passes that repository backlog', async () => {
    const root = await scratch();
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/example-dev', policy: 'own-private' },
        rules: {
          requiredFields: [{ field: 'participants', since: '2026-09-01' }],
          headerFields: [
            { field: 'feedback', reason: 'ids closed together with the task' },
          ],
        },
      }),
    );
    const stage = path.join(root, 'docs/backlog/done');
    await Bun.write(path.join(stage, '2026-09-15-a-task.md'), WITH_JOURNAL);
    const file = path.join(stage, '2026-09-15-a-task.md');
    await stampDocument({
      environment,
      file,
      fields: ['updated', 'completed'],
      now: new Date('2026-09-15T08:08:00Z'),
    });
    const written = await readFile(file, 'utf8');
    expect(keys(written)[5]).toBe('completed');
    /* The checker that used to name this header is the proof it is now right. */
    const report = await inspectBacklogContract({ root });
    expect(report.findings.filter((finding) => finding.reason === 'field-order')).toEqual(
      [],
    );
  });

  test('stamping leaves voices after origin and the declared field closing the header, and the backlog agrees', async () => {
    const root = await scratch();
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/example-dev', policy: 'own-private' },
        rules: {
          headerFields: [{ field: 'feedback', reason: 'reports closed with the task' }],
        },
      }),
    );
    const file = path.join(root, 'docs/backlog/done/2026-09-15-a-task.md');
    await Bun.write(
      file,
      WITH_JOURNAL.replace(
        'tags: [one]\n',
        'tags: [one]\norigin: a recording\nvoices:\n  - abcd1234\nfeedback: report-7\n',
      ),
    );
    await stampDocument({
      environment,
      file,
      fields: ['updated', 'completed'],
      now: new Date('2026-09-15T08:08:00Z'),
    });
    expect(keys(await readFile(file, 'utf8'))).toEqual([
      'title',
      'description',
      'status',
      'created',
      'updated',
      'completed',
      'participants',
      'tags',
      'origin',
      'voices',
      'feedback',
    ]);
    const report = await inspectBacklogContract({ root });
    expect([...report.findings, ...report.unsettleable]).toEqual([]);
  });

  /*
   * The order the stamp reads is the document's own repository's: the suite order, then the
   * fields that repository adds — and the sibling repository it is called from changes nothing.
   */
  test('the order is read from the document own repository, with its own fields last', async () => {
    const root = await scratch();
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'example/example-dev', policy: 'own-private' },
        rules: {
          headerFields: [{ field: 'feedback', reason: 'reports closed with the task' }],
        },
      }),
    );
    const file = path.join(root, 'docs/backlog/inbox/2026-09-15-a-task.md');
    await Bun.write(file, WITH_JOURNAL);
    const order = await declaredHeaderOrder(file);
    expect(order.slice(-3)).toEqual(['origin', 'voices', 'feedback']);
    const bare = await scratch();
    const elsewhere = path.join(bare, 'a-task.md');
    await Bun.write(elsewhere, WITH_JOURNAL);
    expect((await declaredHeaderOrder(elsewhere)).at(-1)).toBe('voices');
  });
});

describe('the first row of a journal that does not exist yet', () => {
  const NO_JOURNAL = `---
title: A task
description: d
status: inbox
updated: 2026-09-15 10:49 +07:00
tags: [one]
---

## Why

x
`;

  test('is written by the tool, in the place the declared order expects', async () => {
    /*
     * The hole that kept a hand typing the time: this writer could append to a
     * journal and not open one, so the FIRST entry of every new task — its
     * `authored` row — was typed from memory. Caught three times in one session,
     * the last by five minutes.
     */
    const root = await scratch();
    const file = path.join(root, 'new-task.md');
    await writeFile(file, NO_JOURNAL);
    const written = await appendParticipant({
      environment,
      file,
      fields: {
        role: 'authored',
        harness: 'Claude Code',
        model: 'Example model',
        address: 'dev:example',
        title: 'Example session',
      },
      now: new Date('2026-09-15T09:22:00Z'),
      fieldOrder: [
        'title',
        'description',
        'status',
        'created',
        'updated',
        'participants',
        'tags',
      ],
    });
    expect(written.at).toBe('2026-09-15 16:22 +07:00');
    const source = await readFile(file, 'utf8');
    const lines = source.split('\n');
    const header = lines.slice(1, lines.indexOf('---', 1));
    expect(header).toEqual([
      'title: A task',
      'description: d',
      'status: inbox',
      'updated: 2026-09-15 16:22 +07:00',
      'participants:',
      '  - role: authored',
      '    harness: Claude Code',
      '    model: Example model',
      '    address: dev:example',
      '    title: Example session',
      '    project: test',
      '    at: 2026-09-15 16:22 +07:00',
      'tags: [one]',
    ]);
  });

  test('a second row lands under the journal the first one opened', async () => {
    const root = await scratch();
    const file = path.join(root, 'two-rows.md');
    await writeFile(file, NO_JOURNAL);
    for (const role of ['authored', 'implemented']) {
      await appendParticipant({
        environment,
        file,
        fields: { role, name: 'Example Author' },
        now: new Date('2026-09-15T09:22:00Z'),
      });
    }
    const source = await readFile(file, 'utf8');
    expect(source.split('participants:').length - 1).toBe(1);
    expect(source.match(/- role:/g)).toHaveLength(2);
  });
});

describe('a field this tool does not write', () => {
  /* As a command line or a script hands it over: a string no type has judged. */
  const misspelt: StampableField[] = JSON.parse('["completd"]');
  const refusal =
    'document-stamp-field-unknown: completd. This tool stamps updated, completed, created, and nothing was written.';

  test('is refused by name with the names it does write, and the header is not rewritten', () => {
    expect(() =>
      stampFrontmatter({ source: DOCUMENT, fields: misspelt, stamp: 'STAMP' }),
    ).toThrow(refusal);
  });

  test('leaves the file on disk as it was', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, DOCUMENT);
    await expect(stampDocument({ file, fields: misspelt, environment })).rejects.toThrow(
      refusal,
    );
    expect(await readFile(file, 'utf8')).toBe(DOCUMENT);
  });

  test('a field it does write is still placed beside updated', async () => {
    const root = await scratch();
    const file = path.join(root, 'task.md');
    await writeFile(file, DOCUMENT);
    const stamped = await stampDocument({ file, fields: ['completed'], environment });
    expect(stamped.fields).toEqual(['completed']);
    const header = (await readFile(file, 'utf8')).split('\n');
    expect(header[header.findIndex((line) => line.startsWith('updated:')) + 1]).toBe(
      `completed: ${stamped.stamp}`,
    );
  });
});
