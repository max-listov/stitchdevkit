/** What the specifications of a project say, read from their Markdown and schema text. */
import { proseMask } from '../../src/markdown-fence.ts';

/** What a quote and its block may differ by: whitespace, escapes and Markdown emphasis. */
export const SQUEEZED = /[\s\\*_>]/;

export const squeezeQuoted = (text: string): string =>
  text.replace(/[\s\\*_>]+/g, ' ').trim();

/** GFM: each space becomes one hyphen, spaces are not collapsed. */
export function headingSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

export function specAnchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const lines = markdown.split('\n');
  const prose = proseMask(lines);
  for (const [index, rawLine] of lines.entries()) {
    if (!prose[index]) continue;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (match?.[1] !== undefined) anchors.add(headingSlug(match[1]));
  }
  return anchors;
}

export function prismaNamesOf(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/^(?:model|enum) (\w+) \{([\s\S]*?)^\}/gm)) {
    const name = match[1] ?? '';
    names.add(name);
    for (const line of (match[2] ?? '').split('\n')) {
      const field = /^\s+(\w+)/.exec(line)?.[1];
      if (field) names.add(`${name}.${field}`);
    }
  }
  return names;
}

export interface RouteRow {
  address: string;
  status: string;
}

/** Rows whose first cell is an address in backticks and a later cell one of `statuses`. */
export function parseRoutes(markdown: string, statuses: readonly string[]): RouteRow[] {
  const rows: RouteRow[] = [];
  const lines = markdown.split('\n');
  const prose = proseMask(lines);
  for (const [index, line] of lines.entries()) {
    if (!prose[index]) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    const address = /^`(\/[^`]+)`$/.exec(cells[1] ?? '')?.[1];
    if (address === undefined) continue;
    const status = cells
      .slice(2)
      .map((cell) => /^`([^`]+)`$/.exec(cell)?.[1])
      .find((cell) => cell !== undefined && statuses.includes(cell));
    if (status !== undefined) rows.push({ address, status });
  }
  return rows;
}

/** `/admin/orders/[id]` -> `admin/orders/[id]/page.tsx`; `?tab=` shares the file of its page. */
export function routePageFile(address: string, rootSegment?: string): string {
  const pathname = address.split('?')[0] ?? '';
  const prefix = rootSegment === undefined ? '/' : `/${rootSegment}`;
  const relative = (
    pathname === prefix || pathname.startsWith(`${prefix}/`)
      ? pathname.slice(prefix.length)
      : pathname
  ).replace(/^\//, '');
  return relative === '' ? 'page.tsx' : `${relative}/page.tsx`;
}

/** A built address has a page, a planned one has none, every page under `listedPrefix` is listed. */
export function inspectRoutes(input: {
  rows: readonly RouteRow[];
  pages: ReadonlySet<string>;
  built: readonly string[];
  planned: readonly string[];
  label: string;
  rootSegment?: string;
  listedPrefix?: string;
}): string[] {
  const findings: string[] = [];
  const listed = new Set<string>();
  for (const row of input.rows) {
    const file = routePageFile(row.address, input.rootSegment);
    listed.add(file);
    if (input.built.includes(row.status) && !input.pages.has(file))
      findings.push(`${row.address}: status ${row.status}, ${file} is missing`);
    if (input.planned.includes(row.status) && input.pages.has(file))
      findings.push(`${row.address}: status ${row.status}, ${file} exists`);
  }
  const { listedPrefix } = input;
  if (listedPrefix !== undefined)
    for (const page of input.pages)
      if (page.startsWith(listedPrefix) && !listed.has(page))
        findings.push(`${page}: page is not in ${input.label}`);
  return findings;
}

function namedInHeading(heading: string): string[] {
  const ticked = [...heading.matchAll(/`(\w+)`/g)].map((match) => match[1] ?? '');
  return ticked.length > 0
    ? ticked.slice(0, 1)
    : heading.split(/[\s,]+/).filter((word) => /^[a-z][A-Za-z-]*$/.test(word));
}

/** The contract comes from the nearest heading or intro line, operations from the table below it. */
export function parseApiOperations(
  markdown: string,
  headers: readonly string[],
  contractIntro: RegExp,
): Set<string> {
  const operations = new Set<string>();
  const lines = markdown.split('\n');
  const prose = proseMask(lines);
  let contracts: string[] = [];
  let inTable = false;
  for (const [index, rawLine] of lines.entries()) {
    if (!prose[index]) {
      inTable = false;
      continue;
    }
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const heading = /^#{2,4}\s+(.+)$/.exec(line)?.[1];
    const intro = contractIntro.exec(line);
    if (heading !== undefined) contracts = namedInHeading(heading);
    else if (intro !== null) contracts = intro.slice(1).filter(Boolean).slice(0, 1);
    if (headers.some((header) => line.startsWith(`| ${header} |`))) inTable = true;
    else if (!line.startsWith('|')) inTable = false;
    else if (inTable && !line.startsWith('|---')) {
      const cell = line.split('|')[1] ?? '';
      const names = cell.includes('`')
        ? [...cell.matchAll(/`(\w+)`/g)].map((match) => match[1] ?? '')
        : [cell.trim()];
      for (const contract of contracts)
        for (const name of names) if (name) operations.add(`${contract}.${name}`);
    }
  }
  return operations;
}
