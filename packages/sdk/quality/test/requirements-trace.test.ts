import { describe, expect, test } from 'bun:test';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { runSemanticCli } from '../src/cli-run.ts';
import {
  blocksOfDocumentXml,
  blocksOfDocx,
  headingStylesOf,
  type LocatedBlock,
  pageOfQuote,
  pagesOfQuote,
  quotePagesOf,
  readZipEntry,
} from '../src/requirements-docx.ts';
import { writeRequirementsOutputs } from '../src/requirements-output-pair.ts';
import { inspectTrace } from '../src/requirements-trace.ts';
import type { TraceEntry, TraceWorld } from '../src/requirements-trace-contract.ts';
import {
  headingSlug,
  inspectRoutes,
  parseApiOperations,
  parseRoutes,
  routePageFile,
  specAnchorsOf,
} from '../src/requirements-trace-specs.ts';

const tempRoot = temporaryRoots();

const world: TraceWorld = {
  idPattern: /^TZ-\d{3}$/,
  blocks: new Map([['TZ-001', 'Deleting an **order** is for an admin only']]),
  blockKinds: new Map([['TZ-001', 'paragraph']]),
  nonRequirements: new Map(),
  pages: new Map([['TZ-001', 2]]),
  taskFiles: new Set(['task.md', 'other.md']),
  taskRequirements: new Map([
    ['task.md', new Set(['TZ-001'])],
    ['other.md', new Set()],
  ]),
  questions: new Set(['Q01']),
  schema: new Set(['Order', 'Order.status']),
  specAnchors: new Map([['docs/spec/sales.md', new Set(['permissions'])]]),
  routes: new Set(['/admin']),
  routesLabel: 'docs/spec/routes.md',
  operations: new Set(['orders.create']),
  specText: 'The command `orderDeadlines.dayTimer` counts the timer',
};
const entry: TraceEntry = {
  id: 'TZ-001',
  quote: 'order is for an admin only',
  section: '2',
  page: 2,
  kind: 'requirement',
  disposition: 'covered',
  spec: 'docs/spec/sales.md#permissions',
  models: ['Order.status'],
  service: 'orders.create',
  screen: '/admin',
  task: 'task.md',
  alsoTasks: [],
  check: 'A seller gets 403',
  questions: [],
};

describe('a trace entry', () => {
  test('a complete entry passes', () => {
    expect(inspectTrace([entry], world)).toEqual([]);
  });

  test('a missing block is reported', () => {
    expect(inspectTrace([], world)).toContain('TZ-001: no trace entry');
  });

  test.each<[string, Partial<TraceEntry>, string]>([
    ['quote', { quote: 'order is for a seller too' }, 'quote is not in the source block'],
    ['page', { page: 3 }, 'page 3 differs'],
    ['anchor', { spec: 'docs/spec/sales.md#none' }, 'anchor'],
    ['spec', { spec: 'docs/spec/none.md' }, 'spec file is missing'],
    ['task', { task: 'none.md' }, 'unknown task'],
    ['no task', { task: null }, 'has no task'],
    ['no check', { check: ' ' }, 'has no check'],
    ['model', { models: ['Order.ghost'] }, 'unknown model'],
    ['decision', { disposition: 'open-question' }, 'decision has no question'],
    ['question', { questions: ['Q99'] }, 'unknown question'],
    ['screen', { screen: '/admin/customers' }, 'not in docs/spec/routes.md'],
    ['service', { service: 'shipments.postShipment' }, 'is not in the specs'],
    ['service prefix', { service: 'orderDeadlines.day' }, 'is not in the specs'],
    [
      'downgraded kind',
      { kind: 'context', task: null, check: null },
      'has no recorded reason',
    ],
    [
      'heading kind',
      { kind: 'heading', task: null, check: null },
      'has no recorded reason',
    ],
    ['task without the claim', { task: 'other.md' }, 'does not claim the block'],
    [
      'alsoTasks without the claim',
      { alsoTasks: ['other.md'] },
      'does not claim the block',
    ],
    ['alsoTasks unknown', { alsoTasks: ['none.md'] }, 'unknown task'],
  ])('%s defect is reported', (_, change, message) => {
    expect(inspectTrace([{ ...entry, ...change }], world).join('\n')).toContain(message);
  });

  test('a literal service from the spec passes', () => {
    expect(
      inspectTrace([{ ...entry, service: 'orderDeadlines.dayTimer' }], world),
    ).toEqual([]);
  });

  test('a block listed with a reason may be context, not a requirement', () => {
    const excused = {
      ...world,
      nonRequirements: new Map([['TZ-001', 'An introductory phrase']]),
    };
    expect(inspectTrace([{ ...entry, kind: 'context', check: null }], excused)).toEqual(
      [],
    );
    expect(inspectTrace([entry], excused).join()).toContain(
      'listed as a non-requirement block',
    );
  });

  test('context on a heading block is refused, heading passes', () => {
    const heading = { ...world, blockKinds: new Map([['TZ-001', 'heading']]) };
    expect(inspectTrace([{ ...entry, kind: 'heading' }], heading)).toEqual([]);
    expect(inspectTrace([{ ...entry, kind: 'context' }], heading).join()).toContain(
      'context on a heading block',
    );
  });

  test('an unknown non-requirement block and a foreign id shape are refused', () => {
    expect(
      inspectTrace([entry], {
        ...world,
        nonRequirements: new Map([['TZ-999', 'x']]),
      }).join(),
    ).toContain('unknown non-requirement block');
    expect(inspectTrace([entry], { ...world, idPattern: /^REQ-/ }).join()).toContain(
      'does not match',
    );
  });

  test('requirements of a task must reach the trace', () => {
    const claiming = {
      ...world,
      taskRequirements: new Map([
        ['task.md', new Set(['TZ-001'])],
        ['other.md', new Set(['TZ-001'])],
      ]),
    };
    expect(inspectTrace([entry], claiming).join()).toContain(
      'other.md: claims TZ-001, trace does not name the task',
    );
    expect(inspectTrace([{ ...entry, alsoTasks: ['other.md'] }], claiming)).toEqual([]);
  });

  test('a quote of markup alone holds no text', () => {
    expect(inspectTrace([{ ...entry, quote: '***' }], world).join()).toContain(
      'quote holds no text',
    );
  });

  test('a frozen task claims nothing and covers no requirement', () => {
    const frozen = {
      ...world,
      frozenTasks: new Set(['task.md', 'other.md']),
      taskRequirements: new Map(),
    };
    expect(inspectTrace([entry], frozen).join()).toContain(
      'requirement is covered by frozen task task.md',
    );
    expect(
      inspectTrace(
        [{ ...entry, disposition: 'open-question', questions: ['Q01'] }],
        frozen,
      ),
    ).toEqual([]);
    expect(
      inspectTrace(
        [
          {
            ...entry,
            disposition: 'open-question',
            questions: ['Q01'],
            alsoTasks: ['other.md'],
          },
        ],
        frozen,
      ),
    ).toEqual([]);
  });

  test('the page of a quote beats the page of its block', () => {
    const split = {
      ...world,
      quotePages: new Map([['TZ-001', { 'order is for an admin only': 8 }]]),
    };
    expect(inspectTrace([{ ...entry, page: 8 }], split)).toEqual([]);
    expect(inspectTrace([entry], split).join()).toContain('page 2 differs from 8');
  });
});

describe('specifications', () => {
  const table = [
    '| `/admin` | 1 | `mock` | `admin/page.tsx` |',
    '| `/admin/orders/[id]` | 3 | `mock` | file |',
    '| `/admin/finance?tab=payroll` | 10 | `mock` | tab |',
    '| `/admin/settings/system` | Outside the brief | `planned` | task |',
    '| `/[locale]/catalog` | 13 | `planned` | task |',
    '| `/[locale]` | 13 | `mock` | file |',
  ].join('\n');
  const pages = new Set([
    'admin/page.tsx',
    'admin/orders/[id]/page.tsx',
    'admin/finance/page.tsx',
    'page.tsx',
  ]);
  const rows = parseRoutes(table, ['mock', 'planned']);
  const inspect = (present: ReadonlySet<string>) =>
    inspectRoutes({
      rows,
      pages: present,
      built: ['mock'],
      planned: ['planned'],
      label: 'docs/spec/routes.md',
      rootSegment: '[locale]',
      listedPrefix: 'admin/',
    }).join('\n');

  test('the route table maps to page files', () => {
    expect(rows.map((row) => row.address)).toContain('/admin/settings/system');
    expect(routePageFile('/[locale]/catalog', '[locale]')).toBe('catalog/page.tsx');
    expect(routePageFile('/[locale]', '[locale]')).toBe('page.tsx');
    expect(routePageFile('/admin/finance?tab=payroll')).toBe('admin/finance/page.tsx');
    expect(inspect(pages)).toBe('');
  });

  test('a route status that disagrees with the tree is reported', () => {
    expect(inspect(new Set(['admin/orders/[id]/page.tsx']))).toContain(
      'status mock, admin/page.tsx is missing',
    );
    expect(inspect(new Set([...pages, 'admin/settings/system/page.tsx']))).toContain(
      'status planned',
    );
    expect(inspect(new Set([...pages, 'admin/ghost/page.tsx']))).toContain(
      'page is not in docs/spec/routes.md',
    );
  });

  test('operations come from the tables under a contract', () => {
    const spec = [
      '### 9.5. `inventory`, prefix `/inventory`',
      '',
      '| Operation | Method and path |',
      '|---|---|',
      '| `listStock` | `GET /` |',
      '',
      '`ordersContract`, prefix `orders`, file',
      '',
      '| Operation | Method and path |',
      '|---|---|',
      '| list | `GET /` |',
      '',
      '## employees and users',
      '',
      '| Operation | Method |',
      '|---|---|',
      '| `list`, `create` | `/employees` |',
      '',
      'Contract `catalogue`, scope `staff`.',
      '',
      '| Method | Purpose |',
      '|---|---|',
      '| `createProduct`, `updateProduct` | Product |',
      '',
      '## Another section',
      '',
      '| Field | Meaning |',
      '|---|---|',
      '| `ghost` | none |',
    ].join('\n');
    const operations = parseApiOperations(
      spec,
      ['Operation', 'Method'],
      /(?:^|\s)[Cc]ontract `(\w+)`|^`(\w+?)Contract`/u,
    );
    for (const name of [
      'inventory.listStock',
      'orders.list',
      'employees.create',
      'catalogue.updateProduct',
    ])
      expect(operations.has(name)).toBe(true);
    expect([...operations].join()).not.toContain('ghost');
  });

  test('heading slugs keep cyrillic', () => {
    /* A Cyrillic heading, built from code points so this file speaks only English. */
    const heading = String.fromCodePoint(0x0420, 0x0430, 0x0441, 0x0447, 0x0451, 0x0442);
    const slug = String.fromCodePoint(0x0440, 0x0430, 0x0441, 0x0447, 0x0451, 0x0442);
    expect(headingSlug(`${heading} Größe (3.3)`)).toBe(`${slug}-größe-33`);
  });

  test('spec anchors, route tables and API tables ignore fenced code examples', () => {
    const markdown = [
      '# Real Heading',
      '```bash',
      '# shell comment is not a heading',
      '| `/fenced-route` | 1 | `mock` | file |',
      '```',
      '~~~markdown',
      '## Fenced Section',
      '| Operation | Method |',
      '|---|---|',
      '| `ghostOp` | `GET /` |',
      '~~~',
      '| `/real-route` | 1 | `mock` | file |',
      '## `orders`',
      '| Operation | Method |',
      '|---|---|',
      '| `realOp` | `GET /` |',
    ].join('\n');
    expect([...specAnchorsOf(markdown)]).toEqual(['real-heading', 'orders']);
    expect(parseRoutes(markdown, ['mock'])).toEqual([
      { address: '/real-route', status: 'mock' },
    ]);
    expect([...parseApiOperations(markdown, ['Operation'], /Contract `(\w+)`/u)]).toEqual(
      ['orders.realOp'],
    );
  });
});

const DOCUMENT = `<?xml version="1.0"?><w:document><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>1. General &amp; main</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">First </w:t></w:r><w:r><w:t>paragraph</w:t></w:r></w:p>
<w:p/>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Right</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:r><w:lastRenderedPageBreak/><w:t>On the second page</w:t></w:r></w:p>
<w:p><w:r><w:t>Glued block</w:t></w:r><w:r><w:lastRenderedPageBreak/><w:t> runs further</w:t></w:r></w:p>
<w:p><w:r><w:t>Third page</w:t></w:r></w:p>
</w:body></w:document>`;

/** A one-file ZIP, written here because a test owns its bytes. */
function zip(name: string, content: string, method: 0 | 8): Uint8Array {
  const data = Buffer.from(content);
  const body = method === 8 ? deflateRawSync(data) : data;
  const nameBytes = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  const start = local.length + nameBytes.length + body.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(start, 16);
  return Buffer.concat([local, nameBytes, body, central, nameBytes, end]);
}

describe('the document index', () => {
  const blocks = blocksOfDocumentXml(DOCUMENT, 'TZ');

  test('blocks keep order, kind, section and table cells', () => {
    expect(
      blocks.map(({ id, kind, section, text }) => [id, kind, section, text]),
    ).toEqual([
      ['TZ-001', 'heading', '1', '1. General & main'],
      ['TZ-002', 'paragraph', '1', 'First paragraph'],
      ['TZ-003', 'table-row', '1', 'Role | Right'],
      ['TZ-004', 'paragraph', '1', 'On the second page'],
      ['TZ-005', 'paragraph', '1', 'Glued block runs further'],
      ['TZ-006', 'paragraph', '1', 'Third page'],
    ]);
  });

  test('a break before the first character moves the block, one inside it splits the quotes', () => {
    expect(blocks.map((block) => block.page)).toEqual([1, 1, 1, 2, 2, 3]);
    const split = blocks[4];
    if (split === undefined) throw new Error('no block');
    expect(pageOfQuote(split, 'Glued')).toBe(2);
    expect(pageOfQuote(split, 'runs further')).toBe(3);
    expect(pageOfQuote(split, 'no such text')).toBeNull();
  });

  test.each<[string, 0 | 8]>([
    ['stored', 0],
    ['deflated', 8],
  ])('a %s member is read from the archive', (_, method) => {
    const archive = zip('word/document.xml', DOCUMENT, method);
    expect(blocksOfDocx(archive, 'TZ')).toHaveLength(6);
    expect(readZipEntry(archive, 'word/other.xml')).toBeNull();
    expect(() => blocksOfDocx(zip('word/other.xml', '', 0), 'TZ')).toThrow(
      'docx-entry-missing: word/document.xml',
    );
  });
  const body = (xml: string) => `<w:document><w:body>${xml}</w:body></w:document>`;
  const p = (text: string, extra = '') =>
    `<w:p>${extra}<w:r><w:t>${text}</w:t></w:r></w:p>`;
  const rendered = '<w:r><w:lastRenderedPageBreak/></w:r>';
  const texts = (xml: string, headings?: ReadonlySet<string>) =>
    blocksOfDocumentXml(body(xml), 'R', headings).map((block) => block.text);

  test('a text box keeps the paragraph around it, and its fallback copy is not read twice', () => {
    expect(
      texts(
        '<w:p><w:r><w:t>before </w:t></w:r><w:r><mc:AlternateContent><mc:Choice><w:txbxContent><w:p><w:r><w:t>box</w:t></w:r></w:p></w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent><w:p><w:r><w:t>box</w:t></w:r></w:p></w:txbxContent></mc:Fallback></mc:AlternateContent></w:r><w:r><w:t>after</w:t></w:r></w:p>',
      ),
    ).toEqual(['box', 'before after']);
  });

  test('a nested table stays inside the cell of the outer row', () => {
    expect(
      texts(
        `<w:tbl><w:tr><w:tc>${p('outer1')}<w:tbl><w:tr><w:tc>${p('inner')}</w:tc></w:tr></w:tbl></w:tc><w:tc>${p('outer2')}</w:tc></w:tr></w:tbl>`,
      ),
    ).toEqual(['outer1 inner | outer2']);
  });

  test('a hard break and the rendered break it caused are one page', () => {
    const blocks = blocksOfDocumentXml(
      body(
        `${p('A')}<w:p><w:r><w:br w:type="page" w:clear="all"/></w:r></w:p><w:p>${rendered}<w:r><w:t>B</w:t></w:r></w:p>${p('C')}`,
      ),
      'R',
    );
    expect(blocks.map((block) => block.page)).toEqual([1, 2, 2]);
  });

  test('a break in two cells of a row turns one page, a quote past it is on the next', () => {
    const cell = (text: string) =>
      `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r><w:r><w:lastRenderedPageBreak/><w:t> far</w:t></w:r></w:p></w:tc>`;
    const blocks = blocksOfDocumentXml(
      body(`<w:tbl><w:tr>${cell('a')}${cell('b')}</w:tr></w:tbl>${p('next')}`),
      'R',
    );
    expect(blocks.map((block) => block.page)).toEqual([1, 2]);
    const row = blocks[0];
    if (row === undefined) throw new Error('no row');
    expect(row.text).toBe('a far | b far');
    expect(pageOfQuote(row, 'a')).toBe(1);
    expect(pageOfQuote(row, 'far |')).toBe(2);
  });

  test('a cell begins on the page of its row, whatever the longest cell did', () => {
    const blocks = blocksOfDocumentXml(
      body(
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>first</w:t></w:r><w:r><w:lastRenderedPageBreak/><w:t> second</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>right</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      ),
      'R',
    );
    const row = blocks[0];
    if (row === undefined) throw new Error('no row');
    expect(pageOfQuote(row, 'second')).toBe(2);
    expect(pageOfQuote(row, 'right')).toBe(1);
  });

  test('a repeated quote has a page for each place', () => {
    const [block] = blocksOfDocumentXml(
      body(
        '<w:p><w:r><w:t>term one</w:t></w:r><w:r><w:lastRenderedPageBreak/><w:t> term two</w:t></w:r></w:p>',
      ),
      'R',
    );
    if (block === undefined) throw new Error('no block');
    expect(pagesOfQuote(block, 'term')).toEqual([1, 2]);
    expect(pagesOfQuote(block, '***')).toEqual([]);
  });

  test('a hard page break parts the words around it', () => {
    const [block] = blocksOfDocumentXml(
      body('<w:p><w:r><w:t>one</w:t><w:br w:type="page"/><w:t>two</w:t></w:r></w:p>'),
      'R',
    );
    if (block === undefined) throw new Error('no block');
    expect(block.text).toBe('one two');
    expect(pageOfQuote(block, 'two')).toBe(2);
  });

  test('a heading is known by its style, spaced attributes, or the localized style table', () => {
    const styled = (value: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${value}" /><w:pPrChange><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>2. Section</w:t></w:r></w:p>`;
    expect(blocksOfDocumentXml(body(styled('Heading1')), 'R')[0]?.kind).toBe('heading');
    const headings = headingStylesOf(
      '<w:styles><w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="2"><w:name w:val="Normal"/></w:style></w:styles>',
    );
    expect([...headings]).toEqual(['1']);
    expect(blocksOfDocumentXml(body(styled('1')), 'R', headings)[0]).toMatchObject({
      kind: 'heading',
      section: '2',
    });
  });

  test('line breaks, hyphens and moved text read as the reader sees them', () => {
    expect(
      texts(
        '<w:p><w:r><w:t>one</w:t><w:br /><w:t>two</w:t><w:br w:type="textWrapping"/><w:t>three</w:t><w:cr/><w:t>a</w:t><w:noBreakHyphen/><w:t>b</w:t></w:r><w:moveFrom><w:r><w:t>old</w:t></w:r></w:moveFrom></w:p>',
      ),
    ).toEqual(['one two three a-b']);
  });

  test('a heading without a number stays in the numbered section', () => {
    const styled = (text: string) =>
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const read = (xml: string) =>
      blocksOfDocumentXml(`<w:body>${xml}</w:body>`, 'TZ').map((block) => block.section);
    expect(
      read(styled('3.2. Pickup') + styled('a whole paragraph without a number')),
    ).toEqual(['3.2', '3.2']);
    expect(read(styled('Introduction') + styled('Summary'))).toEqual([
      'Introduction',
      'Summary',
    ]);
    expect(read(styled('2026 report') + styled('Summary'))).toEqual([
      '2026 report',
      'Summary',
    ]);
  });

  test('only a quote past the first page of its block gets a page of its own', () => {
    const split = blocks.find((block) => block.breaks.length > 0);
    expect(split?.id).toBe('TZ-005');
    expect(
      quotePagesOf(blocks, [
        { id: 'TZ-005', quote: 'Glued block' },
        { id: 'TZ-005', quote: 'runs further' },
        { id: 'TZ-005', quote: 'no such text' },
        { id: 'TZ-999', quote: 'no block' },
      ]),
    ).toEqual({ 'TZ-005': { 'runs further': 3 } });
  });

  test('a quote is located the way it is compared with its block', () => {
    const block: LocatedBlock = {
      id: 'R-001',
      section: '1',
      kind: 'paragraph',
      text: 'a  **b** next',
      page: 1,
      breaks: [8],
    };
    expect(pageOfQuote(block, 'a b')).toBe(1);
    expect(pageOfQuote(block, 'next')).toBe(2);
  });

  test('what is not an archive is refused by name', () => {
    expect(() => readZipEntry(new Uint8Array(40), 'x')).toThrow('docx-not-a-zip-archive');
  });
});

async function put(root: string, file: string, text: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), text);
}

describe('the command', () => {
  async function project() {
    const root = await tempRoot('requirements-trace-');
    await writeFile(path.join(root, 'tz.docx'), zip('word/document.xml', DOCUMENT, 8));
    const run = (args: string[]) => {
      const lines: string[] = [];
      return runSemanticCli(args, {
        cwd: root,
        packageRoot: root,
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      }).then((code) => ({ code, text: lines.join('\n') }));
    };
    const indexed = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'pages.json',
      '--id-prefix',
      'TZ',
    ]);
    expect(indexed.code).toBe(0);
    expect(indexed.text).toContain('TZ-005 lies on two pages');
    const index = JSON.parse(await Bun.file(path.join(root, 'index.json')).text());
    const pages = JSON.parse(await Bun.file(path.join(root, 'pages.json')).text());
    pages.quotePages = { 'TZ-005': { 'runs further': 3 } };
    await writeFile(path.join(root, 'pages.json'), JSON.stringify(pages));
    await put(root, 'docs/spec/main.md', '# Main\n');
    await put(
      root,
      'docs/backlog/planned/task.md',
      `---\ntitle: T\nrequirements:\n${index.blocks
        .map((block: { id: string }) => `  - ${block.id}`)
        .join('\n')}\n---\n`,
    );
    await put(
      root,
      'docs/trace/all.json',
      JSON.stringify(
        index.blocks.map((block: { id: string; kind: string; text: string }) => ({
          id: block.id,
          quote: block.id === 'TZ-005' ? 'runs further' : block.text,
          section: '1',
          page: block.id === 'TZ-005' ? 3 : pages.pages[block.id],
          kind: block.kind === 'heading' ? 'heading' : 'requirement',
          disposition: 'covered',
          spec: 'docs/spec/main.md#main',
          task: 'task.md',
          check: 'A scenario with a number',
        })),
      ),
    );
    await put(
      root,
      'trace.json',
      JSON.stringify({
        schema: 'requirements-trace/v1',
        index: 'index.json',
        pages: 'pages.json',
        trace: 'docs/trace',
        idPattern: '^TZ-\\d{3}$',
        source: 'tz.docx',
        specs: ['docs/spec'],
      }),
    );
    return { root, run };
  }
  const check = ['requirements-trace', '.', '--declaration', 'trace.json'];

  test('a document traced whole passes, pages recomputed from the source', async () => {
    const { run } = await project();
    expect(await run(check)).toEqual({ code: 0, text: '6/6 blocks traced, 6 entries' });
  });

  test('a page map that left the document is refused, and so is another document', async () => {
    const { root, run } = await project();
    const pages = JSON.parse(await Bun.file(path.join(root, 'pages.json')).text());
    pages.pages['TZ-002'] = 4;
    pages.quotePages['TZ-005']['runs further'] = 2;
    await writeFile(path.join(root, 'pages.json'), JSON.stringify(pages));
    const stale = await run(check);
    expect(stale.code).toBe(1);
    expect(stale.text).toContain('TZ-002: page map says 4, the document 1');
    expect(stale.text).toContain('TZ-005: quote page 2 differs from the document 3');
    await writeFile(path.join(root, 'tz.docx'), zip('word/document.xml', DOCUMENT, 0));
    expect((await run(check)).text).toContain(
      'the document differs from the index digest',
    );
  });
  test('words glued together in the index differ from the document', async () => {
    const { root, run } = await project();
    const index = JSON.parse(await Bun.file(path.join(root, 'index.json')).text());
    index.blocks[1].text = 'Firstparagraph';
    await writeFile(path.join(root, 'index.json'), JSON.stringify(index));
    expect((await run(check)).text).toContain(
      'TZ-002: the index differs from the document',
    );
    index.blocks[1].text = 'First\nparagraph';
    await writeFile(path.join(root, 'index.json'), JSON.stringify(index));
    const broken = await run(check);
    expect(broken.text).not.toContain('TZ-002: the index differs');
  });

  test('kind and section of the index are compared with the document', async () => {
    const { root, run } = await project();
    const index = JSON.parse(await Bun.file(path.join(root, 'index.json')).text());
    index.blocks[1].kind = 'heading';
    index.blocks[2].section = 'x';
    await writeFile(path.join(root, 'index.json'), JSON.stringify(index));
    const { text } = await run(check);
    expect(text).toContain('TZ-002: the index says heading, the document paragraph');
    expect(text).toContain('TZ-003: the index says section x, the document 1');
  });

  test('a trace that cannot be read leaves both index files as they were', async () => {
    const { root, run } = await project();
    const before = await Bun.file(path.join(root, 'index.json')).text();
    await writeFile(path.join(root, 'index.json'), `${before} `);
    const refused = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'pages.json',
      '--trace',
      'docs/nowhere',
    ]);
    expect(refused.code).toBe(2);
    expect(await Bun.file(path.join(root, 'index.json')).text()).toBe(`${before} `);
  });

  test('an entry with the page of its block is refused when the quote stands past the break', async () => {
    const { root, run } = await project();
    const pages = JSON.parse(await Bun.file(path.join(root, 'pages.json')).text());
    delete pages.quotePages;
    await writeFile(path.join(root, 'pages.json'), JSON.stringify(pages));
    const file = path.join(root, 'docs/trace/all.json');
    const entries = JSON.parse(await Bun.file(file).text());
    entries[4].page = pages.pages['TZ-005'];
    await writeFile(file, JSON.stringify(entries));
    expect((await run(check)).text).toContain(
      'TZ-005: entry says page 2, the quote stands on 3 of the document',
    );
  });

  test('the index writes quotePages from the quotes of the trace', async () => {
    const { root, run } = await project();
    const indexed = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'pages.json',
      '--id-prefix',
      'TZ',
      '--trace',
      'docs/trace',
    ]);
    expect(indexed).toEqual({ code: 0, text: '6 blocks' });
    const pages = JSON.parse(await Bun.file(path.join(root, 'pages.json')).text());
    expect(pages.quotePages).toEqual({ 'TZ-005': { 'runs further': 3 } });
    expect((await run(check)).code).toBe(0);
  });

  test('a block the document does not hold, a repeated id and a broken claim are findings', async () => {
    const { root, run } = await project();
    const file = path.join(root, 'index.json');
    const index = JSON.parse(await Bun.file(file).text());
    index.blocks[1].id = 'TZ-999';
    index.blocks[2].id = 'TZ-001';
    await writeFile(file, JSON.stringify(index));
    await put(root, 'docs/backlog/planned/broken.md', '---\ntitle: [\n---\n');
    await put(root, 'docs/backlog/planned/scalar.md', '---\nrequirements: TZ-001\n---\n');
    const { text } = await run(check);
    expect(text).toContain('TZ-999: the document has no such block');
    expect(text).toContain('TZ-001: the index holds this id twice');
    expect(text).toContain('broken.md: the header cannot be read');
    expect(text).toContain('scalar.md: requirements is not a list');
  });

  test('a declaration that cannot be read exits 2', async () => {
    const { run } = await project();
    expect(
      (await run(['requirements-trace', '.', '--declaration', 'none.json'])).code,
    ).toBe(2);
    expect((await run(['requirements-index', 'tz.docx'])).code).toBe(2);
  });

  test('requirements-index leaves the input DOCX intact and preserves existing output file modes', async () => {
    const { root, run } = await project();
    const docxBefore = await readFile(path.join(root, 'tz.docx'));
    const docxShaBefore = sha256Hex(docxBefore);
    await chmod(path.join(root, 'index.json'), 0o600);
    await chmod(path.join(root, 'pages.json'), 0o600);
    const result = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'pages.json',
      '--id-prefix',
      'TZ',
    ]);
    expect(result.code).toBe(0);
    const docxAfter = await readFile(path.join(root, 'tz.docx'));
    expect(sha256Hex(docxAfter)).toBe(docxShaBefore);
    const index = JSON.parse(await readFile(path.join(root, 'index.json'), 'utf8'));
    const pages = JSON.parse(await readFile(path.join(root, 'pages.json'), 'utf8'));
    expect(index.sha256).toBe(docxShaBefore);
    expect(Object.keys(pages.pages).length).toBe(index.blocks.length);
    expect((await stat(path.join(root, 'index.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(root, 'pages.json'))).mode & 0o777).toBe(0o600);
    const entries = await readdir(root);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('requirements-index refuses colliding source, index, and pages paths before writing anything', async () => {
    const { root, run } = await project();
    const docxSha = sha256Hex(await readFile(path.join(root, 'tz.docx')));
    const indexBefore = '{"sentinel":"index"}\n';
    const pagesBefore = '{"sentinel":"pages"}\n';
    await writeFile(path.join(root, 'index.json'), indexBefore);
    await writeFile(path.join(root, 'pages.json'), pagesBefore);
    await symlink('tz.docx', path.join(root, 'docx-link.docx'));
    await symlink('index.json', path.join(root, 'index-link.json'));
    await symlink('.', path.join(root, 'same-dir'));

    const cases: Array<[string, string, string, string]> = [
      ['tz.docx', 'tz.docx', 'pages.json', 'resolves to the input document'],
      ['tz.docx', './tz.docx', 'pages.json', 'resolves to the input document'],
      ['tz.docx', 'docx-link.docx', 'pages.json', 'resolves to the input document'],
      ['tz.docx', 'index.json', 'tz.docx', 'resolves to the input document'],
      ['tz.docx', 'index.json', 'docx-link.docx', 'resolves to the input document'],
      ['tz.docx', 'index.json', 'index.json', 'resolve to the same path'],
      ['tz.docx', './index.json', 'index.json', 'resolve to the same path'],
      ['tz.docx', 'index.json', 'index-link.json', 'resolve to the same path'],
      ['tz.docx', 'same-dir/fresh.json', 'fresh.json', 'resolve to the same path'],
    ];

    for (const [sourceArg, indexArg, pagesArg, expectedError] of cases) {
      const refused = await run([
        'requirements-index',
        sourceArg,
        '--index',
        indexArg,
        '--pages',
        pagesArg,
      ]);
      expect(refused.code).toBe(2);
      expect(refused.text).toContain(expectedError);
      expect(sha256Hex(await readFile(path.join(root, 'tz.docx')))).toBe(docxSha);
      expect(await readFile(path.join(root, 'index.json'), 'utf8')).toBe(indexBefore);
      expect(await readFile(path.join(root, 'pages.json'), 'utf8')).toBe(pagesBefore);
      expect(await Bun.file(path.join(root, 'fresh.json')).exists()).toBe(false);
    }
    const entries = await readdir(root);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('requirements-index preserves previous bytes and mode when an output target is a directory or has a missing parent', async () => {
    const { root, run } = await project();
    const indexBefore = '{"keep":"index"}\n';
    const pagesBefore = '{"keep":"pages"}\n';
    await writeFile(path.join(root, 'index.json'), indexBefore);
    await writeFile(path.join(root, 'pages.json'), pagesBefore);
    await chmod(path.join(root, 'index.json'), 0o600);
    await chmod(path.join(root, 'pages.json'), 0o600);
    await mkdir(path.join(root, 'pages-dir'));
    await symlink('pages-dir', path.join(root, 'pages-dir-link'));

    const pagesDirRefusal = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'pages-dir',
    ]);
    expect(pagesDirRefusal.code).toBe(2);
    expect(pagesDirRefusal.text).toContain('is a directory');
    expect(await readFile(path.join(root, 'index.json'), 'utf8')).toBe(indexBefore);
    expect((await stat(path.join(root, 'index.json'))).mode & 0o777).toBe(0o600);

    const symlinkDirRefusal = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'pages-dir-link',
    ]);
    expect(symlinkDirRefusal.code).toBe(2);
    expect(symlinkDirRefusal.text).toContain('is a directory');
    expect(await readFile(path.join(root, 'index.json'), 'utf8')).toBe(indexBefore);
    expect((await stat(path.join(root, 'index.json'))).mode & 0o777).toBe(0o600);

    const indexDirRefusal = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'pages-dir',
      '--pages',
      'pages.json',
    ]);
    expect(indexDirRefusal.code).toBe(2);
    expect(indexDirRefusal.text).toContain('is a directory');
    expect(await readFile(path.join(root, 'pages.json'), 'utf8')).toBe(pagesBefore);
    expect((await stat(path.join(root, 'pages.json'))).mode & 0o777).toBe(0o600);

    const missingParentRefusal = await run([
      'requirements-index',
      'tz.docx',
      '--index',
      'index.json',
      '--pages',
      'missing-parent/pages.json',
    ]);
    expect(missingParentRefusal.code).toBe(2);
    expect(await readFile(path.join(root, 'index.json'), 'utf8')).toBe(indexBefore);
    expect((await stat(path.join(root, 'index.json'))).mode & 0o777).toBe(0o600);
    const entries = await readdir(root);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('writeRequirementsOutputs rolls back index bytes/mode or removes new index when pages rename fails', async () => {
    const root = await tempRoot('requirements-index-rollback-');
    const indexPath = path.join(root, 'index.json');
    const pagesPath = path.join(root, 'pages.json');
    const indexBefore = '{"existing":"index"}\n';
    const pagesBefore = '{"existing":"pages"}\n';
    await writeFile(indexPath, indexBefore);
    await chmod(indexPath, 0o600);
    await writeFile(pagesPath, pagesBefore);
    await chmod(pagesPath, 0o600);

    const secondRenameError = new Error('simulated pages rename failure');
    await expect(
      writeRequirementsOutputs({
        indexPath,
        pagesPath,
        indexLabel: 'index.json',
        pagesLabel: 'pages.json',
        indexPayload: '{"updated":"index"}\n',
        pagesPayload: '{"updated":"pages"}\n',
        pagesMode: 0o600,
        renameFile: async (from, to) => {
          if (to === pagesPath) throw secondRenameError;
          await rename(from, to);
        },
      }),
    ).rejects.toBe(secondRenameError);
    expect(await readFile(indexPath, 'utf8')).toBe(indexBefore);
    expect((await stat(indexPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(pagesPath, 'utf8')).toBe(pagesBefore);
    expect((await readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const freshRoot = await tempRoot('requirements-index-rollback-new-');
    const freshIndex = path.join(freshRoot, 'index.json');
    const freshPages = path.join(freshRoot, 'pages.json');
    await expect(
      writeRequirementsOutputs({
        indexPath: freshIndex,
        pagesPath: freshPages,
        indexLabel: 'index.json',
        pagesLabel: 'pages.json',
        indexPayload: '{"created":"index"}\n',
        pagesPayload: '{"created":"pages"}\n',
        pagesMode: 0o644,
        renameFile: async (from, to) => {
          if (to === freshPages) throw secondRenameError;
          await rename(from, to);
        },
      }),
    ).rejects.toBe(secondRenameError);
    expect(await readdir(freshRoot)).toEqual([]);

    const rollbackError = new Error('simulated restore rename failure');
    let renameCalls = 0;
    let caught: unknown;
    try {
      await writeRequirementsOutputs({
        indexPath,
        pagesPath,
        indexLabel: 'index.json',
        pagesLabel: 'pages.json',
        indexPayload: '{"updated":"index"}\n',
        pagesPayload: '{"updated":"pages"}\n',
        pagesMode: 0o600,
        renameFile: async (from, to) => {
          renameCalls += 1;
          if (renameCalls === 1) {
            await rename(from, to);
            return;
          }
          if (to === pagesPath) throw secondRenameError;
          throw rollbackError;
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    const aggregate = caught instanceof AggregateError ? caught : null;
    expect(aggregate?.cause).toBe(secondRenameError);
    expect(aggregate?.errors).toEqual([secondRenameError, rollbackError]);
    expect((await readdir(root)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
