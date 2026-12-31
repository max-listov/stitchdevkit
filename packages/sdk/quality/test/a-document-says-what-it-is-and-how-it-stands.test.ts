import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DevkitCliOutputSchemas } from 'stitchdevkit/cli';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../../release/src/devkit-cli.ts';
import {
  describeEarlierDocuments,
  inspectDocumentStatuses,
} from '../src/document-status.ts';
import {
  DOCUMENT_STATUSES,
  DocumentStatusReportSchema,
  DocumentTypeSchema,
  documentStatusName,
  documentTypeName,
} from '../src/document-status-schema.ts';
import { DOCUMENT_STATUS_NAMES } from '../src/locales/document-status.ts';

const tempRoot = temporaryRoots();

/** A day after the rule, and one before it. */
const NEW = '2027-01-10 12:00 +04:00';
const OLD = '2026-11-10 12:00 +04:00';

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('document-status-');
  await mkdir(path.join(root, '.git'));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return root;
}

const written = (fields: Record<string, string>, updated = NEW) =>
  `---\n${Object.entries({ title: 'A document', ...fields, updated })
    .map(([field, value]) => `${field}: ${value}`)
    .join('\n')}\n---\n\n# A document\n`;

const said = async (root: string) =>
  (await inspectDocumentStatuses({ root })).findings.map(
    ({ file, line, field, message }) =>
      `${path.basename(file)}:${line} ${field} — ${message}`,
  );

async function devkitDoc(cwd: string, args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runDevkitCli({
    args: ['doc', ...args],
    cwd,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { code, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
}

describe('the header of a research, a decision and an architecture document', () => {
  test('an unknown status, no status and no type are three refusals with their own reasons', async () => {
    const root = await repository({
      'docs/research/a.md': written({ type: 'research', status: 'nonsense' }),
      'docs/research/b.md': written({ type: 'research' }),
      'docs/research/c.md': written({ status: 'waiting' }),
    });
    expect(await said(root)).toEqual([
      'a.md:4 status — status "nonsense" is not one of research: write waiting, completed or outdated',
      'b.md:1 status — no status: write waiting, completed or outdated',
      'c.md:1 type — no type: a document in docs/research/ says type: research',
    ]);
  });

  test('every declared status of every type passes', async () => {
    const files: Record<string, string> = {};
    for (const type of DocumentTypeSchema.options)
      for (const status of DOCUMENT_STATUSES[type]) {
        const folder = {
          research: 'research',
          decision: 'decisions',
          architecture: 'architecture',
        };
        files[`docs/${folder[type]}/${status}.md`] = written({
          type,
          status,
          ...(status === 'superseded' ? { 'superseded-by': 'accepted.md' } : {}),
        });
      }
    const report = await inspectDocumentStatuses({ root: await repository(files) });
    expect(report.findings).toEqual([]);
    expect(report.documents).toHaveLength(8);
    expect(report.documents.find(({ status }) => status === 'waiting')).toEqual({
      file: 'docs/research/waiting.md',
      type: 'research',
      status: 'waiting',
      title: 'A document',
    });
  });

  test('a status of another type is refused, and a type is held to its folder', async () => {
    const root = await repository({
      'docs/architecture/a.md': written({ type: 'architecture', status: 'waiting' }),
      'docs/decisions/b.md': written({ type: 'research', status: 'accepted' }),
      'docs/decisions/c.md': written({ type: 'reference', status: 'accepted' }),
    });
    expect(await said(root)).toEqual([
      'a.md:4 status — status "waiting" is not one of architecture: write active or outdated',
      'b.md:3 type — type "research" in docs/decisions/: write type: decision, or move the document to docs/research/',
      'c.md:3 type — type "reference" in docs/decisions/: write type: decision',
    ]);
  });

  test('a superseded decision names another one that is there', async () => {
    const replaced = (by?: string) =>
      written({
        type: 'decision',
        status: 'superseded',
        ...(by === undefined ? {} : { 'superseded-by': by }),
      });
    const root = await repository({
      'docs/decisions/a.md': replaced(),
      'docs/decisions/b.md': replaced('b.md'),
      'docs/decisions/c.md': replaced('gone.md'),
      'docs/decisions/d.md': replaced('["now.md", gone.md]'),
      'docs/decisions/e.md': replaced('\n  - now.md\n  - gone.md'),
      'docs/decisions/f.md': replaced('now.md'),
      'docs/decisions/g.md': replaced('example/other:docs/decisions/now.md'),
      'docs/decisions/now.md': written({ type: 'decision', status: 'accepted' }),
    });
    const gone =
      'superseded-by "gone.md" is no file of docs/decisions/: write the file name of the decision in its place';
    expect(await said(root)).toEqual([
      'a.md:1 superseded-by — a superseded decision names the one in its place: superseded-by: <file>.md',
      'b.md:5 superseded-by — superseded-by names the document itself',
      `c.md:5 superseded-by — ${gone}`,
      `d.md:5 superseded-by — ${gone}`,
      `e.md:5 superseded-by — ${gone}`,
    ]);
  });

  test('tasks, README files and other folders are not read, and notes below a document are counted', async () => {
    const report = await inspectDocumentStatuses({
      root: await repository({
        'docs/backlog/inbox/a.md': written({ status: 'nonsense' }),
        'docs/decisions/README.md': '# Decisions\n',
        'docs/research/b/notes.md': '# Notes\n',
        'docs/VISION.md': written({ status: 'nonsense' }),
      }),
    });
    expect(report).toMatchObject({
      documents: [],
      findings: [],
      earlier: [],
      material: 1,
    });
  });

  test('the folders are looked for in every documentation root', async () => {
    const root = await repository({
      'shop/docs/research/a.md': written({ type: 'research', status: 'nonsense' }),
    });
    const report = await inspectDocumentStatuses({
      root,
      documentationRoots: ['shop/docs'],
    });
    expect(report.findings.map(({ file }) => file)).toEqual(['shop/docs/research/a.md']);
  });
});

describe('a document from before the rule', () => {
  test('is counted and turns no check red, until it is changed', async () => {
    const root = await repository({
      'docs/research/a.md': written({ type: 'research', status: 'active' }, OLD),
      'docs/research/2026-11-10-b.md': '# No header\n',
    });
    const before = await inspectDocumentStatuses({ root });
    expect(before.findings).toEqual([]);
    expect(new Set(before.earlier.map(({ file }) => file)).size).toBe(2);
    expect(describeEarlierDocuments(before)).toBe(
      '2 document(s) from before 2026-12-30 do not say what they are or how they stand; `devkit doc status` lists them',
    );
    expect(await devkitDoc(root, ['check'])).toMatchObject({ code: 0, stderr: '' });

    await writeFile(
      path.join(root, 'docs/research/a.md'),
      written({ type: 'research', status: 'active' }),
    );
    expect(await devkitDoc(root, ['check'])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining('docs/research/a.md:4 status — status "active"'),
    });
  });

  test('a document without any date is told by Git: a file it does not have yet is new', async () => {
    const root = await tempRoot('document-status-git-');
    const git = (...args: string[]) =>
      requireProcess(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
        root,
        {
          environmentWith: {
            GIT_AUTHOR_DATE: '2026-11-10T12:00:00+04:00',
            GIT_COMMITTER_DATE: '2026-11-10T12:00:00+04:00',
          },
        },
      );
    await mkdir(path.join(root, 'docs/research'), { recursive: true });
    await writeFile(path.join(root, 'docs/research/old.md'), '# Old\n');
    await git('init', '-q');
    await git('add', '.');
    await git('commit', '-qm', 'first');
    await writeFile(path.join(root, 'docs/research/new.md'), '# New\n');
    const report = await inspectDocumentStatuses({ root });
    expect(report.findings.map(({ file, field }) => `${file} ${field}`)).toEqual([
      'docs/research/new.md type',
      'docs/research/new.md status',
    ]);
    expect(new Set(report.earlier.map(({ file }) => file))).toEqual(
      new Set(['docs/research/old.md']),
    );
  });
});

describe('what a person and a program read', () => {
  test('one command lists what waits and what does not say how it stands, and judges nothing', async () => {
    const root = await repository({
      'docs/research/a.md': written({ type: 'research', status: 'waiting' }),
      'docs/research/b.md': written({ type: 'research', status: 'active' }, OLD),
      'docs/research/c.md': written({ type: 'research', status: 'nonsense' }),
    });
    const { code, stdout } = await devkitDoc(root, ['status']);
    expect(code).toBe(0);
    expect(stdout.split('\n')).toEqual([
      'research: 1 waiting',
      '',
      'Waits for a decision:',
      '  docs/research/a.md — A document',
      '',
      'Changed since 2026-12-30 00:00 +04:00 and refused by the check:',
      '  docs/research/c.md:4 status — status "nonsense" is not one of research: write waiting, completed or outdated',
      '',
      'From before, refused once they are changed:',
      '  docs/research/b.md:4 status — status "active" is not one of research: write waiting, completed or outdated',
    ]);
    const json = JSON.parse((await devkitDoc(root, ['status', '--json'])).stdout);
    expect(DocumentStatusReportSchema.parse(json).earlier).toHaveLength(1);
    expect(DevkitCliOutputSchemas.doc.parse(json)).toEqual(json);
    const check = await devkitDoc(root, ['check', '--json']);
    expect(check.code).toBe(1);
    expect(DevkitCliOutputSchemas.doc.parse(JSON.parse(check.stdout))).toMatchObject({
      statuses: [{ file: 'docs/research/c.md', line: 4, field: 'status' }],
      findingsCount: 1,
    });
  });

  test('every type and status has a name in every language, and a foreign word has none', () => {
    for (const language of ['en', 'ru', 'zh'] as const)
      for (const type of DocumentTypeSchema.options) {
        expect(documentTypeName(type, language)).not.toBe('');
        expect(Object.keys(DOCUMENT_STATUS_NAMES[language][type])).toEqual([
          ...DOCUMENT_STATUSES[type],
        ]);
      }
    expect(documentStatusName('research', 'waiting')).toBe('Waits for a decision');
    expect(documentStatusName('decision', 'waiting')).toBeNull();
    expect(documentStatusName('research', 'toString')).toBeNull();
  });
});
