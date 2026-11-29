import { describe, expect, test } from 'bun:test';
import { chmod, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseEpochJournal } from 'stitchdevkit/primitives';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { documentVocabulary } from '../../quality/src/document-vocabulary.ts';
import { initEpochTemplates, SHIPPED_EPOCH_TEMPLATES } from '../src/epochs/init.ts';
import {
  JOURNAL_PLACEHOLDER_NAMES,
  type JournalPlaceholder,
  renderJournalTemplate,
} from '../src/epochs/journal-template.ts';
import { runEpochProbe } from '../src/epochs/probe.ts';
import { createEpochHost } from './epochs-host-fixture.ts';
import { stagedNodeEnvironment } from './epochs-node-fixture.ts';
import { createEpochProject, runEpoch } from './epochs-project-fixture.ts';

const QUALITY_CLI = path.resolve(import.meta.dir, '../../quality/src/semantic-cli.ts');
const JOURNAL_TEMPLATE = path.join(
  SHIPPED_EPOCH_TEMPLATES,
  'docs/epochs/_template-journal.md',
);
const SAFE_PATH = '/usr/bin:/bin';
/** The templates speak English, so the journal they make reads in the ready English vocabulary. */
const ENGLISH = documentVocabulary('en');
const ALARM_SCRIPT = 'docs/operations/epoch-alarm/epoch-alarm.sh';

const EXPECTED_TEMPLATES = [
  'docs/epochs/README.md',
  'docs/epochs/_template-journal.md',
  'docs/epochs/_template-slice.md',
  'docs/operations/epoch-alarm/README.md',
  'docs/operations/epoch-alarm/epoch-alarm.service',
  'docs/operations/epoch-alarm/epoch-alarm.sh',
  'docs/operations/epoch-alarm/epoch-alarm.timer',
  'docs/operations/production-audit.md',
  'scripts/epoch-probe.ts',
  'scripts/release/epoch.ts',
];

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

async function run(command: readonly [string, ...string[]], cwd: string) {
  const { stdout, stderr, exitCode } = await runProcess(command, cwd, { exact: true });
  return { stdout, stderr, exitCode };
}

describe('the shipped epoch templates', () => {
  test('are exactly the files a project is meant to receive, and use no other placeholder than the code fills', async () => {
    expect(await filesUnder(SHIPPED_EPOCH_TEMPLATES)).toEqual(EXPECTED_TEMPLATES);
    for (const file of EXPECTED_TEMPLATES) {
      const text = await readFile(path.join(SHIPPED_EPOCH_TEMPLATES, file), 'utf8');
      const used = [...text.matchAll(/\{\{([A-Za-z]+)\}\}/g)].map((match) => match[1]);
      if (file === 'docs/epochs/_template-journal.md') {
        expect(used.length).toBeGreaterThan(0);
        for (const name of used)
          expect(JOURNAL_PLACEHOLDER_NAMES.some((known) => known === name)).toBe(true);
      } else {
        expect(used).toEqual([]);
      }
    }
  });

  test('the journal template renders into a clean active journal for sample values, first epoch and later ones', async () => {
    const template = await readFile(JOURNAL_TEMPLATE, 'utf8');
    const values: Record<JournalPlaceholder, string> = {
      epochId: 'production/2026-10-05',
      subject: 'production',
      date: '2026-10-05',
      startedAt: '2026-10-05T04:28:36Z',
      releaseSha: '8bf393685ee96d16ce8955982b0506b50276debc',
      releaseActivatedAt: '2026-10-04T10:00:00Z',
      auditNotBefore: '2026-10-07T04:28:36Z',
      cadence: 'P5D',
      scope: 'logical-boundary',
      previousEpochId: '—',
      openedBy: '—',
    };
    for (const previousEpochId of ['—', 'production/2026-09-24']) {
      const text = renderJournalTemplate(template, { ...values, previousEpochId });
      expect(text).not.toContain('{{');
      const journal = parseEpochJournal(text, '2026-10-05-production.md', ENGLISH);
      expect(journal.problems).toEqual([]);
      expect(journal.header).toMatchObject({
        status: 'active',
        epochId: 'production/2026-10-05',
        startedAt: '2026-10-05T04:28:36Z',
        cadence: 'P5D',
        scope: 'logical-boundary',
      });
      expect(journal.releases).toEqual([
        { sha: values.releaseSha, activatedAt: '2026-10-04T10:00:00Z' },
      ]);
      expect(journal.slices).toEqual([]);
    }
  });

  test('the slice skeleton is a canonical heading the parser reads as slice 1', async () => {
    const skeleton = await readFile(
      path.join(SHIPPED_EPOCH_TEMPLATES, 'docs/epochs/_template-slice.md'),
      'utf8',
    );
    const block = /```markdown\n([\s\S]*?)```/.exec(skeleton)?.[1];
    expect(block).toBeDefined();
    const concrete = (block ?? '').replace(
      '### Slice N — <short name>, `YYYY-MM-DDTHH:MM:SSZ`',
      '### Slice 1 — first, `2026-10-08T06:00:00Z`',
    );
    const journal = parseEpochJournal(
      [
        '---',
        'status: active',
        'epochId: production/2026-10-05',
        'startedAt: 2026-10-05T04:28:36Z',
        'releaseSha: 8bf3936',
        'auditNotBefore: 2026-10-07T04:28:36Z',
        'cadence: P5D',
        'scope: logical-boundary',
        '---',
        '## Slices',
        concrete,
      ].join('\n'),
      '2026-10-05-production.md',
      ENGLISH,
    );
    expect(journal.problems).toEqual([]);
    expect(journal.slices.map((slice) => slice.n)).toEqual([1]);
  });

  test('epoch init copies every template, epoch open turns them into a journal, and the project passes the epochs check', async () => {
    const node = await createEpochHost();
    const project = await createEpochProject({ journals: [], vocabulary: 'en' });
    const lines: string[] = [];
    expect(
      await initEpochTemplates({
        projectRoot: project.root,
        force: false,
        write: (line) => lines.push(line),
      }),
    ).toBe(0);
    for (const file of EXPECTED_TEMPLATES) {
      expect(lines).toContain(`wrote ${file}`);
      expect(await readFile(path.join(project.root, file), 'utf8')).toBe(
        await readFile(path.join(SHIPPED_EPOCH_TEMPLATES, file), 'utf8'),
      );
    }

    const hostTime = new Date('2099-10-05T04:28:36.789Z');
    const environment = stagedNodeEnvironment(node, { now: () => hostTime });
    const opened = await runEpoch({
      project,
      environment,
      args: ['open', '--subject', 'production'],
      now: hostTime,
    });
    expect(`${opened.exitCode} ${opened.stderr}`).toBe('0 ');
    for (const command of ['check', 'status', 'context', 'due']) {
      const result = await runEpoch({
        project,
        environment,
        args: [command],
        now: hostTime,
      });
      expect(`${command}: ${result.exitCode} ${result.stderr}`).toBe(`${command}: 0 `);
    }

    const checked = await run(['bun', QUALITY_CLI, 'epochs', project.root], project.root);
    expect(checked.stdout).toContain('1 journal(s), 1 active, no findings');
    expect(checked.exitCode).toBe(0);
    const due = await run(
      ['bun', QUALITY_CLI, 'epochs', project.root, '--due'],
      project.root,
    );
    expect(due.exitCode).toBe(0);
  });

  test('every shipped markdown template has a header the backlog check can read', async () => {
    const project = await createEpochProject({ journals: [], vocabulary: 'en' });
    await initEpochTemplates({
      projectRoot: project.root,
      force: false,
      write: () => {},
    });
    const checked = await run(
      ['bun', QUALITY_CLI, 'backlog', project.root],
      project.root,
    );
    const unparseable = `${checked.stdout}\n${checked.stderr}`
      .split('\n')
      .filter((line) => line.includes('frontmatter-unparseable'));
    expect(unparseable).toEqual([]);
  });

  test('the example probe satisfies the probe contract', async () => {
    const project = await createEpochProject({ journals: [], vocabulary: 'en' });
    await initEpochTemplates({
      projectRoot: project.root,
      force: false,
      write: () => {},
    });
    expect(
      await runEpochProbe({
        script: 'scripts/epoch-probe.ts',
        projectRoot: project.root,
      }),
    ).toEqual({
      status: 'ok',
      metrics: [{ name: 'probe.example', value: 1, unit: 'count' }],
    });
  });

  /*
   * The probe counted over a rolling 24h while the logs of the same slice covered the slice's own
   * window, so one report described two periods. It gets the window the logs were read over.
   */
  test('the example probe counts over the window it is given', async () => {
    const project = await createEpochProject({ journals: [], vocabulary: 'en' });
    await initEpochTemplates({
      projectRoot: project.root,
      force: false,
      write: () => {},
    });
    expect(
      await runEpochProbe({
        script: 'scripts/epoch-probe.ts',
        projectRoot: project.root,
        window: { from: '2026-10-06T00:00:00.000Z', to: '2026-10-06T06:00:00.000Z' },
      }),
    ).toEqual({
      status: 'ok',
      metrics: [
        { name: 'probe.example', value: 1, unit: 'count' },
        { name: 'probe.window', value: 6, unit: 'h' },
      ],
    });
  });

  test('the entry file is one call of runEpochCli', async () => {
    const entry = await readFile(
      path.join(SHIPPED_EPOCH_TEMPLATES, 'scripts/release/epoch.ts'),
      'utf8',
    );
    expect(new Bun.Transpiler({ loader: 'ts' }).transformSync(entry)).toContain(
      'runEpochCli',
    );
    expect(entry.match(/runEpochCli\(/g)).toHaveLength(1);
  });
});

describe('the alarm script', () => {
  async function alarm(qualityExit: number, notifyExit = 0) {
    const project = await createEpochProject({ journals: [], vocabulary: 'en' });
    await initEpochTemplates({
      projectRoot: project.root,
      force: false,
      write: () => {},
    });
    const quality = path.join(project.root, 'fake-quality');
    const notify = path.join(project.root, 'fake-notify');
    const sent = path.join(project.root, 'sent.txt');
    await writeFile(quality, `#!/bin/sh\necho '{"ok":true}'\nexit ${qualityExit}\n`);
    await writeFile(
      notify,
      `#!/bin/sh\nprintf '%s' "$1" > '${sent}'\nexit ${notifyExit}\n`,
    );
    await chmod(quality, 0o755);
    await chmod(notify, 0o755);
    const { exitCode } = await runProcess(
      ['/bin/sh', path.join(project.root, ALARM_SCRIPT)],
      '/',
      {
        environment: {
          PATH: SAFE_PATH,
          EPOCH_QUALITY_COMMAND: quality,
          EPOCH_NOTIFY_COMMAND: notify,
        },
      },
    );
    const message = await readFile(sent, 'utf8').catch(() => null);
    return { exitCode, message };
  }

  test('stays silent when no slice is due', async () => {
    expect(await alarm(0)).toEqual({ exitCode: 0, message: null });
  });

  test('notifies when a slice is due, and a delivered reminder is a success', async () => {
    const result = await alarm(10);
    expect(result.exitCode).toBe(0);
    expect(result.message).toContain('An epoch slice is due');
  });

  test('notifies, and fails, when the journal cannot be read', async () => {
    const result = await alarm(2);
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain('cannot be read (exit code 2)');
  });

  test('fails with the notifier status when delivery fails', async () => {
    expect((await alarm(10, 7)).exitCode).toBe(7);
  });

  test('refuses to run without a notifier', async () => {
    const { exitCode, stderr } = await runProcess(
      ['/bin/sh', path.join(SHIPPED_EPOCH_TEMPLATES, ALARM_SCRIPT)],
      process.cwd(),
      { environment: { PATH: SAFE_PATH } },
    );
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain('EPOCH_NOTIFY_COMMAND');
  });
});
