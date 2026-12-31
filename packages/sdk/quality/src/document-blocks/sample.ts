import type { DocumentBlockName } from './check.ts';

/** What a view answers for: every block of this package, and `records` for the lists other tools write. */
export type SampledBlock = DocumentBlockName | 'records';

/** One block of the sample document. */
export interface DocumentBlockSample {
  readonly block: SampledBlock;
  /** The word after the fence. */
  readonly lang: string;
  /** What the block says. Of `mockup`, whose text is not JSON, the text itself. */
  readonly data: unknown;
  /** Words only this block has. A view that draws it shows every one of them. */
  readonly words: readonly string[];
}

const instant = '2026-01-10T09:00:00+00:00';

const SAMPLES: { readonly [Block in SampledBlock]: Omit<DocumentBlockSample, 'block'> } =
  {
    callout: {
      lang: 'callout',
      data: {
        tone: 'warning',
        title: 'The harbour office moves',
        body: 'Letters go to the blue door from Monday.',
      },
      words: ['The harbour office moves', 'Letters go to the blue door from Monday.'],
    },
    metrics: {
      lang: 'metrics',
      data: {
        items: [
          {
            label: 'Boats moored',
            value: '37 boats',
            tone: 'success',
            chart: { kind: 'line', values: [31, null, 34, 37] },
          },
          { label: 'Free berths', value: '5 berths', hint: 'counted at noon' },
        ],
        source: { from: 'the book of the harbour master', at: '2026-01-10' },
      },
      words: [
        'Boats moored',
        '37 boats',
        'Free berths',
        '5 berths',
        'counted at noon',
        'the book of the harbour master',
      ],
    },
    chart: {
      lang: 'chart',
      data: {
        kind: 'bars',
        title: 'Herring by boat',
        hint: 'weight of one morning',
        unit: 'kg',
        source: { from: 'the scales of the fish hall', at: '2026-01-10 10:00 +00:00' },
        absent: 'not weighed',
        parts: ['First trip', 'Second trip'],
        rows: [
          { name: 'Grey Petrel', values: [30, 18], note: 'two trips' },
          { name: 'Little Auk', value: 31 },
          { name: 'Old Puffin', value: null },
        ],
      },
      words: [
        'Herring by boat',
        'weight of one morning',
        'the scales of the fish hall',
        'First trip',
        'Second trip',
        'Grey Petrel',
        'two trips',
        'Little Auk',
        'Old Puffin',
        'not weighed',
      ],
    },
    flow: {
      lang: 'flow',
      data: {
        steps: [
          { label: 'Weigh the catch', sub: 'on the pier', state: 'done' },
          { label: 'Pack it in ice', state: 'active' },
          { label: 'Load the van', state: 'wait' },
        ],
      },
      words: ['Weigh the catch', 'on the pier', 'Pack it in ice', 'Load the van'],
    },
    timeline: {
      lang: 'timeline',
      data: {
        legend: [{ tone: 'danger', label: 'storm warning' }],
        events: [
          {
            date: '2026-01-10 06:20',
            title: 'First boat out',
            body: 'It carried two nets.',
          },
          { date: '2026-01-10 11:45', title: 'Wind turned north', tone: 'danger' },
        ],
      },
      words: [
        'storm warning',
        'First boat out',
        'It carried two nets.',
        'Wind turned north',
      ],
    },
    graph: {
      lang: 'graph',
      data: {
        nodes: [
          { id: 'pier', label: 'Pier seven', sub: 'landing', col: 0, row: 0 },
          { id: 'store', label: 'Cold store', col: 1, row: 0 },
        ],
        edges: [{ from: 'pier', to: 'store', label: 'by handcart' }],
      },
      words: ['Pier seven', 'landing', 'Cold store', 'by handcart'],
    },
    offers: {
      lang: 'offers',
      data: {
        title: 'Two rope makers',
        checkedAt: instant,
        brands: {
          knot: { status: 'unknown', name: 'Knot and Sons' },
          hemp: { status: 'unknown', name: 'Hemp Yard' },
        },
        items: [
          {
            id: 'knot',
            brand: 'knot',
            title: 'Mooring rope, forty metres',
            verification: 'review',
            price: { amount: 80, currency: 'USD', scope: 'per coil' },
            facts: [{ label: 'Breaking load', value: '9 tonnes' }],
            action: { url: 'https://example.com/knot' },
          },
          {
            id: 'hemp',
            brand: 'hemp',
            title: 'Tarred line, sixty metres',
            verification: 'review',
            price: { amount: 65, currency: 'USD', scope: 'per reel' },
            facts: [{ label: 'Delivery', value: 'four days' }],
            action: { url: 'https://example.com/hemp' },
          },
        ],
      },
      words: [
        'Two rope makers',
        'Mooring rope, forty metres',
        'Tarred line, sixty metres',
      ],
    },
    benchmark: {
      lang: 'benchmark',
      data: {
        title: 'Who writes the tide table best',
        subtitle: 'The numbers are made up',
        recordedAt: '2026-01-10 09:00 +00:00',
        models: [
          {
            id: 'gull',
            name: 'Gull model',
            profile: 'usual settings',
            verdict: 'Short and exact.',
            passed: 3,
            evaluated: 4,
            planned: 4,
            examples: [],
          },
          {
            id: 'heron',
            name: 'Heron model',
            profile: 'usual settings',
            verdict: 'Slow and careful.',
            passed: 2,
            evaluated: 4,
            planned: 4,
            examples: [],
          },
        ],
      },
      words: ['Who writes the tide table best', 'Gull model', 'Heron model'],
    },
    bench: {
      lang: 'bench',
      data: {
        subject: 'text',
        title: 'Answers of the night watch',
        recordedAt: '2026-01-10 09:00 +00:00',
        tasks: [{ id: 'log', title: 'Write the log' }],
        variants: [
          { id: 'seal', name: 'Seal variant', catalogId: 'sample/seal' },
          { id: 'otter', name: 'Otter variant', catalogId: 'sample/otter' },
        ],
        attempts: [
          { id: '1', variant: 'seal', task: 'log', outcome: 'passed', seconds: 2 },
          { id: '2', variant: 'otter', task: 'log', outcome: 'failed', seconds: 5 },
        ],
      },
      words: ['Answers of the night watch', 'Seal variant', 'Otter variant'],
    },
    mockup: {
      lang: 'mockup',
      data: `<style>
  .quay { padding: 12px; border-radius: 10px; background: #16324a; color: #fff }
  .quay b { display: block }
</style>
<div class="quay">
  <b>Lighthouse keeper</b>
  <button type="button">Ring the bell</button>
  <details>
    <summary>Lamps on duty</summary>
    <p>Two of three</p>
  </details>
</div>`,
      words: ['Lighthouse keeper', 'Ring the bell', 'Lamps on duty'],
    },
    records: {
      lang: 'harbour-bookings',
      data: [
        { skipper: 'Maren', guests: 4, pier: 'east side' },
        { skipper: 'Tobias', guests: 2, pier: 'west side' },
      ],
      words: ['Maren', 'east side', 'Tobias', 'west side'],
    },
  };

/** The names a view has to answer for, in the order of the sample. */
export const SAMPLED_BLOCKS: readonly SampledBlock[] = [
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
  'records',
];

/** The blocks of the sample document, one of every kind. */
export const DOCUMENT_BLOCK_SAMPLES: readonly DocumentBlockSample[] = SAMPLED_BLOCKS.map(
  (block) => ({ block, ...SAMPLES[block] }),
);

/** The text inside the fence of a sample. */
export function sampleCode(sample: DocumentBlockSample): string {
  return typeof sample.data === 'string'
    ? sample.data
    : JSON.stringify(sample.data, null, 2);
}

/** A Markdown document with one block of every kind, for a view to show. */
export function documentBlockSample(): string {
  const parts = DOCUMENT_BLOCK_SAMPLES.map(
    (sample) => `\`\`\`${sample.lang}\n${sampleCode(sample)}\n\`\`\``,
  );
  return `# A day in the harbour\n\nOne block of every kind.\n\n${parts.join('\n\n')}\n`;
}
