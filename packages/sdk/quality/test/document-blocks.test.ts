import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  BenchArtifactFileSchema,
  BenchSeriesSchema,
  benchInstant,
  benchSeriesId,
  benchSourceOf,
  benchSummary,
  checkDocumentBlocks,
  DEFAULT_BENCH_OUTCOME_WORDS,
  DOCUMENT_BLOCK_SCHEMAS,
  exportDocumentBlockJsonSchemas,
  isDataRecordsBlock,
  isKnownDocumentBlock,
  offerActionLabel,
  offerFreshness,
  readDocumentBlock,
  readRecords,
  TextBenchDetailsSchema,
} from 'stitchdevkit/quality/document-blocks';
import { z } from 'zod';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import { typecheckedBy } from './fixtures/typescript-project.ts';

const tempRoot = temporaryRoots();
const PACKAGE_ROOT = path.resolve(import.meta.dir, '..');
const BIOME = path.resolve(devkitPackageRoot, '../..', 'node_modules/.bin/biome');

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY4sAAAAASUVORK5CYII=';

function validOffersPayload() {
  return {
    title: 'Cloud plans',
    checkedAt: '2026-12-20T10:00:00Z',
    expiresAt: '2026-12-27T10:00:00Z',
    timeZone: 'Europe/Berlin',
    brands: {
      acme: {
        status: 'known',
        name: 'Acme Cloud',
        logo: { src: '/img/brands/acme.svg' },
      },
      beta: {
        status: 'unknown',
        name: 'Beta Compute',
      },
    },
    items: [
      {
        id: 'acme-pro',
        brand: 'acme',
        title: 'Pro tier',
        recommended: true,
        verification: 'review',
        price: {
          amount: 20,
          currency: 'EUR',
          usdEquivalent: 22,
          scope: 'monthly',
        },
        facts: [{ label: 'Region', value: 'Frankfurt', countryCode: 'DE' }],
        action: { url: 'https://example.com/acme-pro', label: 'Subscribe' },
      },
      {
        id: 'beta-basic',
        brand: 'beta',
        title: 'Basic tier',
        verification: 'estimate',
        price: {
          amount: 15,
          currency: 'USD',
          scope: 'monthly',
        },
        facts: [{ label: 'Region', value: 'US East' }],
        action: { url: 'https://example.com/beta-basic' },
      },
    ],
  };
}

function validBenchmarkPayload() {
  return {
    title: 'Text model eval',
    subtitle: 'Short synthesis tasks',
    recordedAt: '2026-12-20 05:00 +00:00',
    models: [
      {
        id: 'model-a',
        name: 'Model A',
        profile: 'default · org/model-a',
        verdict: 'Strong accuracy',
        passed: 4,
        evaluated: 5,
        planned: 5,
        textModes: [
          {
            mode: 'direct',
            passed: 4,
            evaluated: 5,
            expected: 5,
            medianSeconds: 1.4,
          },
        ],
        examples: [
          {
            task: 'summary',
            mode: 'direct',
            seconds: 1.2,
            outcome: 'passed',
            text: 'Summary output',
            checks: [{ label: 'Format', passed: true }],
            image: { src: SAMPLE_PNG_DATA_URL, width: 1, height: 1 },
          },
        ],
      },
    ],
  };
}

function validBenchPayload() {
  return {
    subject: 'text',
    title: 'Unified model benchmark',
    recordedAt: '2026-12-20T05:00:00Z',
    ways: [{ id: 'direct', label: 'Direct', short: 'd' }],
    tasks: [{ id: 't1', title: 'Task 1' }],
    variants: [
      {
        id: 'v1',
        name: 'Variant 1',
        catalogId: 'vendor/model-1',
        resourceCost: {
          scope: '1x attempt',
          weightsBytes: 0,
          peakRssBytes: { missing: 'remote API' },
          rssAfterBytes: { missing: 'remote API' },
          cpuPercent: 0,
          gpuPercent: { missing: 'remote API' },
          rtf: { missing: 'text modality' },
          secondsPerAttempt: 1.1,
          usd: 0.002,
        },
        values: {
          cost: 0.002,
          quality: { passed: 1, evaluated: 1, expected: 1 },
          latency: { value: 1.1, note: 'p50' },
          gpu: { missing: 'cloud' },
        },
      },
    ],
    attempts: [
      {
        id: 'a1',
        variant: 'v1',
        task: 't1',
        way: 'direct',
        outcome: 'passed',
        seconds: 1.1,
        session: {
          address: 'runner-1:session-42',
          runId: 'run-1',
          modelId: 'vendor/model-1',
          reasoningEffort: 'high',
          promptSha256: 'a'.repeat(64),
        },
        audio: { id: 'b'.repeat(24), peaks: [0.1, 0.5], seconds: 2.3 },
        media: {
          id: 'c'.repeat(24),
          kind: 'image',
          width: 640,
          height: 480,
          seconds: null,
          poster: null,
          inputs: [{ role: 'source', label: 'Input', id: 'd'.repeat(24) }],
        },
      },
    ],
    measurements: [
      { key: 'cost', label: 'Cost', kind: 'money', scope: 'variant', better: 'lower' },
    ],
    gaps: [{ variant: 'v2', task: 't1', reason: 'rate limited' }],
  };
}

describe('document data blocks schemas and strict parser', () => {
  test('parses the built-in document data blocks with defaults and discriminated narrowing', () => {
    expect(Object.keys(DOCUMENT_BLOCK_SCHEMAS)).toEqual([
      'callout',
      'metrics',
      'chart',
      'flow',
      'timeline',
      'graph',
      'offers',
      'benchmark',
      'bench',
      'mockup',
    ]);
    expect(isKnownDocumentBlock('callout')).toBe(true);
    expect(isKnownDocumentBlock('base-callout')).toBe(false);
    expect(isKnownDocumentBlock('unknown-block')).toBe(false);

    const callout = readDocumentBlock('callout', JSON.stringify({ body: 'Heads up' }));
    expect(callout.ok).toBe(true);
    if (callout.ok && callout.lang === 'callout') {
      expect(callout.data).toEqual({ tone: 'neutral', body: 'Heads up' });
    }

    const metrics = readDocumentBlock(
      'metrics',
      JSON.stringify({ items: [{ label: 'Latency', value: '12 ms', tone: 'success' }] }),
    );
    expect(metrics.ok).toBe(true);
    if (metrics.ok && metrics.lang === 'metrics') {
      expect(metrics.data.items).toHaveLength(1);
    }

    const flow = readDocumentBlock(
      'flow',
      JSON.stringify({ steps: [{ label: 'Build', state: 'done' }, { label: 'Verify' }] }),
    );
    expect(flow.ok).toBe(true);
    if (flow.ok && flow.lang === 'flow') {
      expect(flow.data.steps[1]?.state).toBe('wait');
    }

    const timeline = readDocumentBlock(
      'timeline',
      JSON.stringify({
        legend: [{ tone: 'accent', label: 'Milestone' }],
        events: [{ date: '2026-12-20 05:00', title: 'Released', tone: 'accent' }],
      }),
    );
    expect(timeline.ok).toBe(true);

    const graph = readDocumentBlock(
      'graph',
      JSON.stringify({
        nodes: [
          { id: 'a', label: 'Source', col: 0, row: 0 },
          { id: 'b', label: 'Sink', col: 1, row: 0, tone: 'success' },
        ],
        edges: [{ from: 'a', to: 'b', label: 'pipes' }],
      }),
    );
    expect(graph.ok).toBe(true);
    if (graph.ok && graph.lang === 'graph') {
      expect(graph.data.edges[0]?.dashed).toBe(false);
    }

    const offers = readDocumentBlock('offers', JSON.stringify(validOffersPayload()));
    expect(offers.ok).toBe(true);

    const benchmark = readDocumentBlock(
      'benchmark',
      JSON.stringify(validBenchmarkPayload()),
    );
    expect(benchmark.ok).toBe(true);

    const bench = readDocumentBlock('bench', JSON.stringify(validBenchPayload()));
    expect(bench.ok).toBe(true);
    if (bench.ok && bench.lang === 'bench') {
      expect(bench.data.outcomes).toEqual(DEFAULT_BENCH_OUTCOME_WORDS);
      expect(bench.data.timing).toEqual({ label: 'time', hint: null });
    }
  });

  test('rejects retired base-* names without fallback, unknown blocks, malformed JSON, invalid tone, and dropped extra fields', () => {
    const retiredCallout = readDocumentBlock(
      'base-callout',
      JSON.stringify({ body: 'Should not fall back' }),
    );
    expect(retiredCallout.ok).toBe(false);
    if (!retiredCallout.ok) {
      expect(retiredCallout.kind).toBe('unknown');
      expect(retiredCallout.reason).toBe(
        'retired block name "base-callout" — use "callout" instead',
      );
    }

    const retiredUnknown = readDocumentBlock('base-mystery', '{}');
    expect(retiredUnknown.ok).toBe(false);
    if (!retiredUnknown.ok) {
      expect(retiredUnknown.kind).toBe('unknown');
      expect(retiredUnknown.reason).toContain('retired "base-" prefix on "base-mystery"');
      expect(retiredUnknown.reason).toContain('callout');
    }

    const unknown = readDocumentBlock('mystery', '{}');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.kind).toBe('unknown');
      expect(unknown.reason).toContain('callout');
    }

    const badJson = readDocumentBlock('callout', '{body: "not-json"}');
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.kind).toBe('not-json');

    const badTone = readDocumentBlock(
      'callout',
      JSON.stringify({ body: 'Hi', tone: 'positive' }),
    );
    expect(badTone.ok).toBe(false);
    if (!badTone.ok) {
      expect(badTone.kind).toBe('invalid');
      expect(badTone.detail).toContain('tone');
    }

    const topDropped = readDocumentBlock(
      'callout',
      JSON.stringify({ body: 'Hi', text: 'Typo' }),
    );
    expect(topDropped.ok).toBe(false);
    if (!topDropped.ok) {
      expect(topDropped.kind).toBe('invalid');
      expect(topDropped.detail).toContain('text — unknown field in block schema');
    }

    const nestedDropped = readDocumentBlock(
      'timeline',
      JSON.stringify({
        events: [{ date: '2026-12-20', title: 'Launch', text: 'Should be body' }],
      }),
    );
    expect(nestedDropped.ok).toBe(false);
    if (!nestedDropped.ok) {
      expect(nestedDropped.kind).toBe('invalid');
      expect(nestedDropped.detail).toContain(
        'events.0.text — unknown field in block schema',
      );
    }

    // Extension schemas are supported while built-ins remain authoritative
    const customSchema = z.object({ heading: z.string() });
    const extraOk = readDocumentBlock('custom', JSON.stringify({ heading: 'Hello' }), {
      custom: customSchema,
    });
    expect(extraOk).toEqual({
      ok: true,
      lang: 'custom',
      data: { heading: 'Hello' },
    });

    const extraDropped = readDocumentBlock(
      'custom',
      JSON.stringify({ heading: 'Hello', extra: true }),
      { custom: customSchema },
    );
    expect(extraDropped.ok).toBe(false);
    if (!extraDropped.ok) {
      expect(extraDropped.detail).toContain('extra — unknown field in block schema');
    }
  });

  test('enforces all offers refinements and freshness/action label helpers', () => {
    const expiredBeforeCheck = validOffersPayload();
    expiredBeforeCheck.expiresAt = '2026-12-19T10:00:00Z';
    const r1 = readDocumentBlock('offers', JSON.stringify(expiredBeforeCheck));
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.detail).toContain('expiresAt must be later than checkedAt');

    const dupId = validOffersPayload();
    if (dupId.items[1]) dupId.items[1].id = 'acme-pro';
    const r2 = readDocumentBlock('offers', JSON.stringify(dupId));
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.detail).toContain('duplicate offer id');

    const unknownBrand = validOffersPayload();
    if (unknownBrand.items[0]) unknownBrand.items[0].brand = 'missing-brand';
    const r3 = readDocumentBlock('offers', JSON.stringify(unknownBrand));
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.detail).toContain('offer brand must be declared in brands');

    const twoRecommended = validOffersPayload();
    if (twoRecommended.items[1]) twoRecommended.items[1].recommended = true;
    const r4 = readDocumentBlock('offers', JSON.stringify(twoRecommended));
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.detail).toContain('at most one offer can be recommended');

    const missingUsd = validOffersPayload();
    if (missingUsd.items[0]) delete missingUsd.items[0].price.usdEquivalent;
    const r5 = readDocumentBlock('offers', JSON.stringify(missingUsd));
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.detail).toContain('usdEquivalent is required');

    const credUrl = new URL('https://example.com/offer');
    credUrl.username = 'alice';
    credUrl.password = 'secret';
    const withCreds = validOffersPayload();
    if (withCreds.items[0]) withCreds.items[0].action.url = credUrl.toString();
    const r6 = readDocumentBlock('offers', JSON.stringify(withCreds));
    expect(r6.ok).toBe(false);
    if (!r6.ok)
      expect(r6.detail).toContain('Expected an HTTP(S) URL without credentials');

    const badZone = validOffersPayload();
    badZone.timeZone = 'Mars/Olympus_Mons';
    const r7 = readDocumentBlock('offers', JSON.stringify(badZone));
    expect(r7.ok).toBe(false);
    if (!r7.ok) expect(r7.detail).toContain('Unknown IANA time zone');

    const parsed = readDocumentBlock('offers', JSON.stringify(validOffersPayload()));
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.lang === 'offers') {
      expect(offerFreshness(parsed.data, Date.parse('2026-12-19T00:00:00Z'))).toBe(
        'future',
      );
      expect(offerFreshness(parsed.data, Date.parse('2026-12-21T00:00:00Z'))).toBe(
        'checked',
      );
      expect(offerFreshness(parsed.data, Date.parse('2026-12-28T00:00:00Z'))).toBe(
        'expired',
      );
      const first = parsed.data.items[0];
      const second = parsed.data.items[1];
      expect(first && offerActionLabel(first, 'checked')).toBe('Subscribe');
      expect(first && offerActionLabel(first, 'expired')).toBe('Check price');
      expect(second && offerActionLabel(second, 'checked')).toBe('Confirm price');
      expect(
        second && offerActionLabel(second, 'checked', { confirmPrice: 'Verify quote' }),
      ).toBe('Verify quote');
    }
  });

  test('validates bench series helpers, text benchmark sidecars, and generic hyphenated records', () => {
    const series = BenchSeriesSchema.parse({
      id: 'run/eval-1',
      source: { kind: 'benchmark', runId: 'eval-1' },
      ...validBenchPayload(),
    });
    expect(benchSummary(series)).toMatchObject({
      id: 'run/eval-1',
      variants: 1,
      attempts: 1,
      passed: 1,
      resourceCostComplete: true,
    });
    expect(benchSeriesId({ kind: 'benchmark', runId: 'eval-1' })).toBe('run/eval-1');
    expect(benchSourceOf('run/eval-1')).toEqual({ kind: 'benchmark', runId: 'eval-1' });
    expect(benchSourceOf('speech/v1')).toEqual({ kind: 'voice-bench', runId: 'v1' });
    expect(benchSourceOf('image/m1')).toEqual({
      kind: 'media-bench',
      subject: 'image',
      runId: 'm1',
    });
    expect(benchSourceOf('acme/repo/docs/bench.md')).toEqual({
      kind: 'document',
      repoKey: 'acme/repo',
      path: 'docs/bench.md',
      host: '',
    });
    expect(benchSourceOf('not-valid')).toBeNull();
    expect(benchInstant('2026-12-20 05:00 +00:00')).toBe(
      Date.parse('2026-12-20T05:00:00+00:00'),
    );
    expect(benchInstant('not-a-date')).toBe(0);

    expect(
      TextBenchDetailsSchema.safeParse({
        examples: validBenchmarkPayload().models[0]?.examples ?? [],
      }).success,
    ).toBe(true);
    expect(
      BenchArtifactFileSchema.safeParse({
        html: '<p>ok</p>',
        image: { src: SAMPLE_PNG_DATA_URL, width: 1, height: 1 },
      }).success,
    ).toBe(true);

    // Generic hyphenated records blocks
    expect(isDataRecordsBlock('acme-claims')).toBe(true);
    expect(isDataRecordsBlock('base-callout')).toBe(false);
    expect(isDataRecordsBlock('json')).toBe(false);
    expect(isDataRecordsBlock('Acme-Claims')).toBe(false);

    expect(
      readRecords(
        'acme-claims',
        JSON.stringify([
          { id: 'c1', active: true, count: 3, tags: ['a', 'b'], note: null },
        ]),
      ),
    ).toEqual([{ id: 'c1', active: true, count: 3, tags: ['a', 'b'], note: null }]);
    expect(readRecords('base-claims', JSON.stringify([{ id: 'c1' }]))).toBeNull();
    expect(readRecords('json', JSON.stringify([{ id: 'c1' }]))).toBeNull();
    expect(readRecords('acme-claims', '[]')).toBeNull();
    expect(readRecords('acme-claims', '[{}]')).toBeNull();
    expect(readRecords('acme-claims', '[{"nested":{"a":1}}]')).toBeNull();
    expect(readRecords('acme-claims', 'not json')).toBeNull();
  });

  test('a question to the reader is refused in a document, and the block itself stays readable in an answer', () => {
    const question = [
      '```question',
      '{"id": "a", "question": "Which one?", "options": []}',
      '```',
    ];
    const text = (lines: readonly string[]) =>
      ['# Plan', '', ...lines, '', 'End.'].join('\n');
    expect(checkDocumentBlocks(text(question))).toEqual([
      {
        line: 3,
        lang: 'question',
        message: expect.stringContaining('write the options as text or a table'),
      },
    ]);
    expect(checkDocumentBlocks(text([]))).toEqual([]);
    expect(checkDocumentBlocks(text(['````markdown', ...question, '````']))).toEqual([]);
    /* A repository that declares a block of this name draws it in its documents. */
    const declared = { question: z.looseObject({ id: z.string() }) };
    expect(checkDocumentBlocks(text(question), declared)).toEqual([]);
    expect(readDocumentBlock('question', '{}')).toMatchObject({
      ok: false,
      kind: 'unknown',
    });
  });

  test('checkDocumentBlocks skips nested 4-backtick examples, handles tildes/CRLF, catches unclosed fences, and refuses retired base-* blocks', () => {
    const cleanDoc = [
      '# Syntax guide',
      '',
      '````markdown',
      '```callout',
      '{"body": "broken example", "text": "ignored because nested"}',
      '```',
      '````',
      '',
      '```callout',
      '{"body": "Real block"}',
      '```',
      '',
      '~~~metrics',
      '{"items": [{"label": "Pass", "value": "100%"}]}',
      '~~~',
    ].join('\r\n');
    expect(checkDocumentBlocks(cleanDoc)).toEqual([]);

    const brokenDoc = [
      '# Broken',
      '',
      '```callout',
      '{"body": "ok", "extra": 1}',
      '```',
      '',
      '```base-metrics',
      '{"items": [{"label": "Legacy", "value": "1"}]}',
      '```',
      '',
      '```metrics',
      '{"items": [{"label": "Unclosed", "value": "1"}]}',
    ].join('\n');
    expect(checkDocumentBlocks(brokenDoc)).toEqual([
      {
        line: 3,
        lang: 'callout',
        message: 'does not match the block schema: extra — unknown field in block schema',
      },
      {
        line: 7,
        lang: 'base-metrics',
        message: 'retired block name "base-metrics" — use "metrics" instead',
      },
      {
        line: 11,
        lang: 'metrics',
        message: 'unclosed block fence',
      },
    ]);

    const schemas = exportDocumentBlockJsonSchemas();
    expect(Object.keys(schemas).sort()).toEqual(
      Object.keys(DOCUMENT_BLOCK_SCHEMAS).sort(),
    );
    for (const [lang, schema] of Object.entries(schemas)) {
      /* The text of a mockup is HTML. */
      if (lang === 'mockup') continue;
      /* A block of several kinds has a schema for each of them. */
      const kinds = z.array(z.looseObject({})).parse(schema.oneOf ?? [schema]);
      for (const kind of kinds) {
        expect(kind.type).toBe('object');
        expect(typeof kind.properties).toBe('object');
      }
    }
  });
});

describe('devkit quality doc-blocks CLI and quality check integration', () => {
  async function runCli(cwd: string, argv: readonly string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSemanticCli(argv, {
      cwd,
      packageRoot: PACKAGE_ROOT,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }

  test('doc-blocks CLI checks files, emits JSON schemas, and formats findings with file:line lang — message', async () => {
    const root = await tempRoot('doc-blocks-cli-');
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/clean.md'),
      '# Clean\n\n```callout\n{"body":"All good"}\n```\n',
    );

    const ok = await runCli(root, ['doc-blocks', 'docs/clean.md']);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('✅ doc-blocks: 1 file(s) verified');
    expect(ok.err).toBe('');

    const schemas = await runCli(root, ['doc-blocks', '--schemas']);
    expect(schemas.code).toBe(0);
    const parsedSchemas = JSON.parse(schemas.out);
    expect(Object.keys(parsedSchemas).sort()).toEqual(
      Object.keys(DOCUMENT_BLOCK_SCHEMAS).sort(),
    );

    await writeFile(
      path.join(root, 'docs/broken.md'),
      '# Broken\n\n```callout\n{"body":"Oops","text":"typo"}\n```\n\n```base-metrics\n{"items":[{"label":"Old","value":"1"}]}\n```\n',
    );
    const failed = await runCli(root, ['doc-blocks', 'docs']);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain(
      'docs/broken.md:3 callout — does not match the block schema: text — unknown field in block schema',
    );
    expect(failed.err).toContain(
      'docs/broken.md:7 base-metrics — retired block name "base-metrics" — use "metrics" instead',
    );

    const failedJson = await runCli(root, ['doc-blocks', 'docs', '--json']);
    expect(failedJson.code).toBe(1);
    expect(JSON.parse(failedJson.out)).toMatchObject({
      schema: 'document-blocks-check/v1',
      checkedFiles: 2,
      findings: [
        {
          file: 'docs/broken.md',
          line: 3,
          lang: 'callout',
        },
        {
          file: 'docs/broken.md',
          line: 7,
          lang: 'base-metrics',
        },
      ],
    });

    expect((await runCli(root, ['doc-blocks', '--help'])).code).toBe(0);
    expect((await runCli(root, ['doc-blocks', '--schemas', 'docs'])).code).toBe(2);
    expect((await runCli(root, ['doc-blocks', 'docs/missing.md'])).code).toBe(2);
  });

  test('devkit quality check fails on a broken or retired block under docs/ and passes once fixed', async () => {
    const root = await tempRoot('doc-blocks-quality-check-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await mkdir(path.join(root, 'node_modules/.bin'), { recursive: true });
    await symlink(BIOME, path.join(root, 'node_modules/.bin/biome'));
    await typecheckedBy(root, ['src/**/*.ts']);
    await writeFile(path.join(root, 'src/index.ts'), 'export const value = 1;\n');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'doc-blocks-fixture',
        private: true,
        type: 'module',
        main: './src/index.ts',
      }),
    );
    await writeFile(
      path.join(root, 'biome.json'),
      JSON.stringify({
        root: true,
        formatter: { enabled: false },
        files: { includes: ['src/**'] },
      }),
    );
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/doc-blocks-fixture' },
        rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
      }),
    );
    requireProcessSync(['git', 'init', '-q', '-b', 'main'], root);

    await writeFile(
      path.join(root, 'docs/report.md'),
      '# Report\n\n```callout\n{"body":"Bad","tone":"positive"}\n```\n',
    );
    const red = await runCli(root, ['check']);
    expect(red.code).toBe(1);
    expect(red.err).toContain('docs/report.md:3 callout');
    expect(red.err).toContain('❌ quality: document blocks failed');

    await writeFile(
      path.join(root, 'docs/report.md'),
      '# Report\n\n```base-callout\n{"body":"Retired"}\n```\n',
    );
    const retired = await runCli(root, ['check']);
    expect(retired.code).toBe(1);
    expect(retired.err).toContain(
      'docs/report.md:3 base-callout — retired block name "base-callout" — use "callout" instead',
    );

    await writeFile(
      path.join(root, 'docs/report.md'),
      '# Report\n\n```callout\n{"body":"Good","tone":"success"}\n```\n',
    );
    const green = await runCli(root, ['check']);
    expect(green.code).toBe(0);
    expect(green.out).toContain('→ document blocks');
    expect(green.out).toContain('✅ doc-blocks: 1 file(s) verified');
  });

  test('a repository reads its own blocks by the schemas its passport names', async () => {
    const root = await tempRoot('devkit-own-blocks-');
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    const declare = (schemas: string) =>
      writeFile(
        path.join(root, '.passport.json'),
        JSON.stringify({
          schemaVersion: 1,
          identity: { repositoryId: 'owner/own-blocks' },
          rules: { documentBlocks: { schemas } },
        }),
      );
    const document = (lang: string, body: object) =>
      writeFile(
        path.join(root, 'docs/story.md'),
        `# Story\n\n\`\`\`${lang}\n${JSON.stringify(body)}\n\`\`\`\n`,
      );
    const zod = JSON.stringify(Bun.resolveSync('zod', import.meta.dir));
    await writeFile(
      path.join(root, 'src/blocks.ts'),
      `import { z } from ${zod};\nexport const documentBlockSchemas = { screenplay: z.object({ title: z.string() }) };\n`,
    );
    await document('screenplay', { title: 'Diner' });
    expect((await runCli(root, ['doc-blocks'])).code).toBe(0);

    await declare('src/blocks.ts');
    expect(await runCli(root, ['doc-blocks'])).toMatchObject({ code: 0, err: '' });
    expect((await runCli(root, ['doc-blocks', '--schemas'])).out).toContain('screenplay');
    await document('screenplay', { title: 'Diner', scenes: 3 });
    expect((await runCli(root, ['doc-blocks'])).err).toContain(
      'docs/story.md:3 screenplay — does not match the block schema: scenes',
    );
    await document('base-screenplay', { title: 'Diner' });
    expect((await runCli(root, ['doc-blocks'])).err).toContain(
      'retired block name "base-screenplay" — use "screenplay" instead',
    );

    /* A declaration that cannot be followed is refused and never read as no declaration. */
    const refusals: ReadonlyArray<readonly [string, string, string]> = [
      ['absent.ts', '', 'cannot be loaded'],
      ['src/empty.ts', 'export const other = 1;\n', 'must export documentBlockSchemas'],
      [
        'src/retired.ts',
        "export const documentBlockSchemas = { 'base-screenplay': { safeParse() {} } };\n",
        'must not use the retired "base-" prefix',
      ],
      [
        'src/theirs.ts',
        'export const documentBlockSchemas = { callout: { safeParse() {} } };\n',
        'is a block this package defines',
      ],
      [
        'src/shape.ts',
        "export const documentBlockSchemas = { own: { title: 'string' } };\n",
        'is not a Zod schema',
      ],
    ];
    for (const [file, content, reason] of refusals) {
      if (content !== '') await writeFile(path.join(root, file), content);
      await declare(file);
      const refused = await runCli(root, ['doc-blocks']);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain(reason);
    }
  });
});
