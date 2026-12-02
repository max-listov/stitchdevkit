import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../src/canonical-json.ts';
import { readPlanTasks } from './plan-tasks.ts';
import {
  blocksOfDocx,
  type LocatedBlock,
  pageOfQuote,
  pagesOfQuote,
} from './requirements-docx.ts';
import { inspectTrace } from './requirements-trace.ts';
import {
  type RequirementBlock,
  type RequirementPages,
  RequirementPagesSchema,
  RequirementsIndexSchema,
  type RequirementsTraceDeclaration,
  type TraceEntry,
  TraceEntrySchema,
  type TraceWorld,
} from './requirements-trace-contract.ts';
import { readRoutePages } from './requirements-trace-route-pages.ts';
import {
  inspectRoutes,
  parseApiOperations,
  parseRoutes,
  prismaNamesOf,
  type RouteRow,
  specAnchorsOf,
} from './requirements-trace-specs.ts';

const NonRequirementsSchema = z.object({ blocks: z.record(z.string(), z.string()) });

/** A line break has no one spelling across indexers; two words glued into one are a different text. */
const spaced = (text: string) => text.replace(/\s+/g, ' ').trim();

async function namesIn(directory: string, suffix: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.endsWith(suffix)).sort();
}

/** The saved index and page map against the document they were taken from. */
function inspectSourcePages(
  blocks: ReadonlyMap<string, LocatedBlock>,
  index: readonly RequirementBlock[],
  pages: RequirementPages,
): string[] {
  const findings: string[] = [];
  if (blocks.size !== index.length)
    findings.push(`the document holds ${blocks.size} blocks, the index ${index.length}`);
  for (const { id, text, kind, section } of index) {
    const block = blocks.get(id);
    if (block === undefined) {
      findings.push(`${id}: the document has no such block`);
      continue;
    }
    if (spaced(block.text) !== spaced(text))
      findings.push(`${id}: the index differs from the document`);
    if (block.kind !== kind)
      findings.push(`${id}: the index says ${kind}, the document ${block.kind}`);
    if (block.section !== section)
      findings.push(
        `${id}: the index says section ${section}, the document ${block.section}`,
      );
    if (pages.pages[id] !== block.page)
      findings.push(
        `${id}: page map says ${pages.pages[id]}, the document ${block.page}`,
      );
    for (const [quote, page] of Object.entries(pages.quotePages?.[id] ?? {})) {
      const located = pageOfQuote(block, quote);
      if (located !== page)
        findings.push(`${id}: quote page ${page} differs from the document ${located}`);
    }
  }
  return findings;
}

async function readRouteRows(
  root: string,
  declaration: RequirementsTraceDeclaration,
): Promise<{ rows: RouteRow[]; findings: string[] }> {
  const { routes } = declaration;
  if (routes === undefined) return { rows: [], findings: [] };
  const text = await readFile(path.join(root, routes.document), 'utf8');
  const rows = parseRoutes(text, [...routes.built, ...routes.planned]);
  if (routes.pages === undefined) return { rows, findings: [] };
  const { pages, conflicts } = await readRoutePages(path.join(root, routes.pages));
  return {
    rows,
    findings: [
      ...conflicts.map((conflict) => `${routes.pages}: ${conflict}`),
      ...inspectRoutes({
        rows,
        pages,
        built: routes.built,
        planned: routes.planned,
        label: routes.document,
        ...(routes.rootSegment === undefined ? {} : { rootSegment: routes.rootSegment }),
        ...(routes.listedPrefix === undefined
          ? {}
          : { listedPrefix: routes.listedPrefix }),
      }),
    ],
  };
}

/** The entries of a trace directory, one JSON array per file. */
export async function readTraceEntries(directory: string): Promise<TraceEntry[]> {
  const entries: TraceEntry[] = [];
  for (const file of await namesIn(directory, '.json'))
    entries.push(
      ...TraceEntrySchema.array().parse(
        JSON.parse(await readFile(path.join(directory, file), 'utf8')),
      ),
    );
  return entries;
}

/** The page an entry claims against the page its quote has in the document itself. */
function inspectEntryPages(
  blocks: ReadonlyMap<string, LocatedBlock>,
  entries: readonly TraceEntry[],
): string[] {
  return entries.flatMap(({ id, quote, page }) => {
    const block = blocks.get(id);
    const located = block === undefined ? [] : pagesOfQuote(block, quote);
    return located.length === 0 || located.includes(page)
      ? []
      : [
          `${id}: entry says page ${page}, the quote stands on ${located[0]} of the document`,
        ];
  });
}

/** Every finding of one declaration, and how much of the document the trace holds. */
export async function inspectRequirementsTrace(
  root: string,
  declaration: RequirementsTraceDeclaration,
): Promise<{ findings: string[]; blocks: number; traced: number; entries: number }> {
  const read = (file: string) => readFile(path.join(root, file), 'utf8');
  const index = RequirementsIndexSchema.parse(JSON.parse(await read(declaration.index)));
  const pages = RequirementPagesSchema.parse(JSON.parse(await read(declaration.pages)));
  const findings: string[] = [];
  const entries = await readTraceEntries(path.join(root, declaration.trace));
  if (declaration.source !== undefined) {
    const bytes = await readFile(path.join(root, declaration.source));
    if (sha256Hex(bytes) !== index.sha256)
      findings.push(`${declaration.source}: the document differs from the index digest`);
    const prefix = /^(.*)-\d+$/.exec(index.blocks[0]?.id ?? '')?.[1] ?? 'R';
    const located = new Map(
      blocksOfDocx(bytes, prefix).map((block) => [block.id, block]),
    );
    findings.push(...inspectSourcePages(located, index.blocks, pages));
    findings.push(...inspectEntryPages(located, entries));
  }
  const nonRequirements =
    declaration.nonRequirements === undefined
      ? {}
      : NonRequirementsSchema.parse(JSON.parse(await read(declaration.nonRequirements)))
          .blocks;
  const { tasks, unreadable } = await readPlanTasks(root, declaration.backlogRoots);
  findings.push(...unreadable.map((file) => `${file}: the header cannot be read`));
  const seenIds = new Set<string>();
  for (const { id } of index.blocks) {
    if (seenIds.has(id)) findings.push(`${id}: the index holds this id twice`);
    seenIds.add(id);
  }
  const claiming = tasks.filter((task) => task.stage !== 'icebox');
  for (const task of claiming) {
    const claimed = task.fields.requirements;
    if (claimed !== undefined && !Array.isArray(claimed))
      findings.push(`${task.file}: requirements is not a list`);
  }
  const specAnchors = new Map<string, Set<string>>();
  const texts: string[] = [];
  for (const directory of declaration.specs)
    for (const name of await namesIn(path.join(root, directory), '.md')) {
      const file = path.posix.join(directory, name);
      const text = await read(file);
      specAnchors.set(file, specAnchorsOf(text));
      texts.push(text);
    }
  for (const file of declaration.specTexts) texts.push(await read(file));
  const specText = texts.join('\n');
  const schema = new Set<string>();
  if (declaration.prismaSchema !== undefined) {
    const directory = path.join(root, declaration.prismaSchema);
    for (const name of await namesIn(directory, '.prisma'))
      for (const known of prismaNamesOf(
        await readFile(path.join(directory, name), 'utf8'),
      ))
        schema.add(known);
  }
  const questions = new Set<string>();
  if (declaration.questions !== undefined) {
    const pattern = new RegExp(declaration.questions.pattern, 'gu');
    for (const file of declaration.questions.files)
      for (const match of (await read(file)).matchAll(pattern)) questions.add(match[0]);
  }
  const routes = await readRouteRows(root, declaration);
  findings.push(...routes.findings);
  const { operations } = declaration;
  const world: TraceWorld = {
    idPattern: new RegExp(declaration.idPattern, 'u'),
    blocks: new Map(index.blocks.map((block) => [block.id, block.text])),
    blockKinds: new Map(index.blocks.map((block) => [block.id, block.kind])),
    nonRequirements: new Map(Object.entries(nonRequirements)),
    pages: new Map(Object.entries(pages.pages)),
    quotePages: new Map(Object.entries(pages.quotePages ?? {})),
    taskFiles: new Set(tasks.map((task) => task.file)),
    frozenTasks: new Set(
      tasks.filter((task) => task.stage === 'icebox').map((task) => task.file),
    ),
    taskRequirements: new Map(
      claiming.map((task) => {
        const claimed = task.fields.requirements;
        return [task.file, new Set(Array.isArray(claimed) ? claimed.map(String) : [])];
      }),
    ),
    questions,
    schema,
    specAnchors,
    routes: new Set(routes.rows.map((route) => route.address)),
    routesLabel: declaration.routes?.document ?? 'the declared routes',
    operations:
      operations === undefined
        ? new Set()
        : parseApiOperations(
            specText,
            operations.headers,
            new RegExp(operations.contractIntro, 'u'),
          ),
    specText,
  };
  findings.push(...inspectTrace(entries, world));
  return {
    findings,
    blocks: index.blocks.length,
    traced: new Set(entries.map((entry) => entry.id)).size,
    entries: entries.length,
  };
}
