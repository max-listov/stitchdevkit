import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  checkDocumentBlocks,
  DOCUMENT_BLOCK_SAMPLES,
  DOCUMENT_BLOCK_SCHEMAS,
  documentBlockSample,
  documentViewAnswers,
  readRecords,
} from 'stitchdevkit/quality/document-blocks';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { sampleCode } from '../src/document-blocks/sample.ts';
import { inspectDocumentViews } from '../src/document-views.ts';
import { readPassport } from '../src/passport.ts';

const tempRoot = temporaryRoots();
const EVERY: string[] = DOCUMENT_BLOCK_SAMPLES.map(({ block }) => block);

/* It draws a block as its values, one on a line. `CARDS` are shown by name alone, `RAW` as their code. */
const VIEWER = `
const [cards, raw] = [process.env.CARDS ?? '', process.env.RAW ?? ''].map((names) => names.split(','));
const values = (data: unknown): string[] =>
  data !== null && typeof data === 'object' ? Object.values(data).flatMap(values) : [String(data)];
const text = await Bun.file(process.argv.at(-1)!).text();
for (const [, lang = '', code = ''] of text.matchAll(/^\`\`\`(\\S+)\\n([\\s\\S]*?)\\n\`\`\`$/gm))
  console.log(raw.includes(lang) ? code : cards.includes(lang) ? 'A block ' + lang : values(JSON.parse(code)).join('\\n'));
`;

async function program(
  view: Record<string, unknown>,
  shows: { cards?: string; raw?: string } = {},
) {
  const root = await tempRoot('devkit-document-views-');
  await writeFile(path.join(root, 'viewer.ts'), VIEWER);
  const prints = [
    'env',
    `CARDS=${shows.cards ?? ''}`,
    `RAW=${shows.raw ?? ''}`,
    process.execPath,
    'viewer.ts',
  ];
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/viewer' },
      rules: { documentBlocks: { views: { window: { prints, ...view } } } },
    }),
  );
  return root;
}

async function views(root: string, ...args: string[]) {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await runSemanticCli(['doc-views', ...args], {
    cwd: root,
    packageRoot: path.resolve(import.meta.dir, '..'),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('the sample document', () => {
  test('has every block of the package once, and each is valid', () => {
    expect(EVERY.toSorted()).toEqual(
      [...Object.keys(DOCUMENT_BLOCK_SCHEMAS), 'records'].toSorted(),
    );
    expect(checkDocumentBlocks(documentBlockSample())).toEqual([]);
    for (const sample of DOCUMENT_BLOCK_SAMPLES)
      if (sample.block === 'records')
        expect(readRecords(sample.lang, sampleCode(sample))).not.toBeNull();
  });

  test('its words are in the block they belong to and in no other', () => {
    for (const { block, words } of DOCUMENT_BLOCK_SAMPLES)
      for (const word of words)
        expect(
          DOCUMENT_BLOCK_SAMPLES.filter((other) => sampleCode(other).includes(word)).map(
            (other) => other.block,
          ),
          word,
        ).toEqual([block]);
  });

  test('is printed for a viewer to be written against', async () => {
    const { code, out } = await views(await tempRoot('devkit-no-passport-'), '--sample');
    expect([code, out]).toEqual([0, documentBlockSample()]);
  });
});

describe('a program that shows documents', () => {
  test('passes when it answers for every block and shows the sample', async () => {
    expect(await views(await program({ draws: EVERY }))).toMatchObject({
      code: 0,
      out: '✅ doc-views: window',
      err: '',
    });
  });

  test('is red by the name of the block it says nothing of', async () => {
    const root = await program({
      draws: EVERY.filter((block) => block !== 'base-bench'),
    });
    const { code, err } = await views(root);
    expect(code).toBe(1);
    expect(err).toStartWith('  window: base-bench — it does not say whether it draws');
    expect(err.split('\n')).toHaveLength(2);
  });

  test('is red when a block it draws is absent or shown as its code', async () => {
    const root = await program(
      { draws: EVERY },
      { cards: 'base-graph', raw: 'base-metrics' },
    );
    const { code, err } = await views(root);
    expect(code).toBe(1);
    expect(err).toContain('window: base-graph — it does not show «Pier seven»');
    expect(err).toContain('window: base-metrics — it shows the code of the block, not');
    expect(err.split('\n')).toHaveLength(3);
  });

  test('may leave a block with a reason, and shows a card with its name in place of the code', async () => {
    const view = {
      draws: EVERY.filter((block) => block !== 'base-offers'),
      leaves: { 'base-offers': 'no prices on paper' },
    };
    expect((await views(await program(view, { cards: 'base-offers' }))).code).toBe(0);
    const { code, err } = await views(await program(view, { raw: 'base-offers' }));
    expect(code).toBe(1);
    expect(err).toContain('show a card with its name, and the code when it is opened');
  });

  test('is red when its command fails, and says what the command said', async () => {
    const root = await program({
      draws: EVERY,
      prints: ['sh', '-c', 'echo "no window here" >&2; exit 3'],
    });
    expect((await views(root)).err).toContain('ended with 3: no window here');
  });

  test('a window of another system is judged by what it says, and that it was not shown is said', async () => {
    const root = await program({ draws: ['base-callout'], on: ['darwin'] });
    const [report] = await inspectDocumentViews({
      root,
      passport: await readPassport(root),
      platform: 'linux',
    });
    expect(report?.notShown).toBe('its command runs on darwin');
    expect(report?.findings).toHaveLength(EVERY.length - 1);
  });

  test('a repository that shows no documents declares nothing', async () => {
    const root = await tempRoot('devkit-no-views-');
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'owner/plain' } }),
    );
    expect((await views(root)).code).toBe(0);
    expect(await views(root, 'window')).toMatchObject({
      code: 2,
      err: expect.stringContaining('there is no view window; declared: none'),
    });
  });

  test('answers for the blocks its repository defines, once each, and for no others', () => {
    const own = ['base-storyboard'];
    expect(documentViewAnswers({ draws: [...EVERY, ...own] }, own)).toEqual([]);
    expect(
      documentViewAnswers(
        { draws: [...EVERY, 'base-old'], leaves: { records: 'x' } },
        own,
      )
        .map(({ block }) => block)
        .toSorted(),
    ).toEqual(['base-old', 'base-storyboard', 'records']);
  });
});
