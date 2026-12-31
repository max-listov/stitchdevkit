import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ResearchStatusSchema } from '../src/document-status-schema.ts';
import {
  describeResearchContract,
  inspectResearchContract,
  inspectResearchDocument,
} from '../src/research-contract.ts';
import {
  RESEARCH_HEADER_FIELDS,
  ResearchKindSchema,
} from '../src/research-contract-schema.ts';

const tempRoot = temporaryRoots();

async function corpus(documents: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-research-');
  for (const [file, source] of Object.entries(documents)) {
    const absolute = path.join(root, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, source);
  }
  return root;
}

function header(fields: Record<string, string>): string {
  return [
    '---',
    ...Object.entries(fields).map(([key, value]) => `${key}: ${value}`),
    '---',
    '',
    'body',
    '',
  ].join('\n');
}

describe('the research header the suite declares', () => {
  test('the vocabulary is closed, and active is not one of the states', () => {
    expect(ResearchKindSchema.options).toEqual([
      'source',
      'question',
      'measurement',
      'snapshot',
      'batch',
    ]);
    expect(ResearchStatusSchema.options).toEqual(['waiting', 'completed', 'outdated']);
    expect(ResearchStatusSchema.safeParse('active').success).toBe(false);
    /* Order is part of the declaration, so two documents compare by eye. */
    expect(RESEARCH_HEADER_FIELDS.indexOf('question')).toBeLessThan(
      RESEARCH_HEADER_FIELDS.indexOf('verdict'),
    );
  });

  test('a completed document without a verdict is named, with the line to jump to', () => {
    const inspection = inspectResearchDocument({
      file: 'docs/research/2026-09-15-x.md',
      source: header({
        title: 'x',
        type: 'research',
        kind: 'question',
        status: 'completed',
        question: 'does it hold',
        created: '2026-09-15',
      }),
    });
    expect(inspection.findings.map((finding) => [finding.field, finding.line])).toEqual([
      ['verdict', 1],
    ]);
    expect(inspection.findings[0]?.reason).toMatch(/owes a verdict/);
  });

  test('an empty value is not a value', () => {
    const inspection = inspectResearchDocument({
      file: 'docs/research/x.md',
      source: header({
        title: 'x',
        kind: 'question',
        status: 'completed',
        question: 'q',
        verdict: '',
        created: '2026-09-15',
      }),
    });
    expect(inspection.findings.map((finding) => finding.field)).toEqual(['verdict']);
  });

  test('each kind owes what it owes, and a batch owes no question', () => {
    const source = inspectResearchDocument({
      file: 'a.md',
      source: header({
        title: 'a',
        kind: 'source',
        status: 'waiting',
        created: '2026-09-15',
      }),
    });
    expect(source.findings.map((finding) => finding.field)).toEqual([
      'question',
      'source-url',
    ]);
    const snapshot = inspectResearchDocument({
      file: 'b.md',
      source: header({
        title: 'b',
        kind: 'snapshot',
        status: 'waiting',
        question: 'what is it now',
        created: '2026-09-15',
      }),
    });
    expect(snapshot.findings.map((finding) => finding.field)).toEqual(['valid-until']);
    const batch = inspectResearchDocument({
      file: 'c.md',
      source: header({
        title: 'c',
        kind: 'batch',
        status: 'waiting',
        created: '2026-09-15',
      }),
    });
    expect(batch.findings).toEqual([]);
  });

  test('status active is refused by name, with the reason it is refused', () => {
    const inspection = inspectResearchDocument({
      file: 'd.md',
      source: header({
        title: 'd',
        kind: 'question',
        status: 'active',
        question: 'q',
        created: '2026-09-15',
      }),
    });
    expect(inspection.findings.map((finding) => finding.field)).toEqual(['status']);
    expect(inspection.findings[0]?.reason).toMatch(/distinguishes nothing/);
    expect(inspection.status).toBeNull();
    expect(inspection.marked).toBe(false);
  });

  test('a snapshot past its date reads as outdated without being a finding', () => {
    const inspection = inspectResearchDocument({
      file: 'e.md',
      source: header({
        title: 'e',
        kind: 'snapshot',
        status: 'completed',
        question: 'q',
        verdict: 'v',
        'valid-until': '2026-09-01',
        created: '2026-08-01',
      }),
      today: new Date('2026-09-15T00:00:00Z'),
    });
    expect(inspection.expired).toBe(true);
    expect(inspection.findings).toEqual([]);
  });

  test('the historical corpus is counted rather than reddened', async () => {
    const root = await corpus({
      'docs/research/2026-01-01-old.md': header({
        title: 'old',
        type: 'research',
        status: 'active',
        created: '2026-01-01',
      }),
      'docs/research/2026-09-15-new.md': header({
        title: 'new',
        type: 'research',
        status: 'active',
        created: '2026-09-15',
      }),
    });
    const report = await inspectResearchContract({
      root,
      since: '2026-09-10',
      today: new Date('2026-09-15T00:00:00Z'),
    });
    expect(report.examined).toBe(2);
    /* Only the document written after the rule began is judged. */
    expect(report.findings.map((finding) => finding.file)).toEqual([
      'docs/research/2026-09-15-new.md',
      'docs/research/2026-09-15-new.md',
    ]);
    /* And the historical one is named, so the size of the migration is visible. */
    expect(report.unmarked).toEqual([
      'docs/research/2026-01-01-old.md',
      'docs/research/2026-09-15-new.md',
    ]);
    expect(describeResearchContract(report)).toMatch(/2 predate the form/);
  });

  test('an empty corpus says it read nothing rather than reporting order', async () => {
    const root = await corpus({ 'docs/architecture/x.md': header({ title: 'x' }) });
    const report = await inspectResearchContract({ root });
    expect(report.examined).toBe(0);
    expect(describeResearchContract(report)).toMatch(/NOT examined/);
  });

  test('a clean corpus is clean, and says how much it read', async () => {
    const root = await corpus({
      'docs/research/2026-09-15-a.md': header({
        title: 'a',
        type: 'research',
        kind: 'measurement',
        status: 'completed',
        question: 'how long does it take',
        verdict: '126 ms',
        take: 'code',
        created: '2026-09-15',
        updated: '2026-09-15',
      }),
    });
    const report = await inspectResearchContract({
      root,
      since: '2026-09-01',
      today: new Date('2026-09-15T00:00:00Z'),
    });
    expect(report.findings).toEqual([]);
    expect(report.unmarked).toEqual([]);
    expect(describeResearchContract(report)).toBe(
      '0 finding(s) across 1 research document(s)',
    );
  });
});
