import { z } from 'zod';
import { type BenchBlock, BenchBlockSchema } from './bench.ts';
import { type Chart, ChartSchema, chartAsWrittenNow } from './chart.ts';
import { type Mockup, MockupSchema, mockupRefusal } from './mockup.ts';
import { type OffersBlock, OffersBlockSchema } from './offers.ts';
import {
  type Callout,
  CalloutSchema,
  type Flow,
  FlowSchema,
  type Graph,
  GraphSchema,
  type Metrics,
  MetricsSchema,
  type Timeline,
  TimelineSchema,
} from './schemas.ts';
import { type TextBenchBlock, TextBenchBlockSchema } from './text-bench.ts';

/** Canonical map from built-in document data block fence language to its Zod schema. */
export const DOCUMENT_BLOCK_SCHEMAS: {
  readonly callout: typeof CalloutSchema;
  readonly metrics: typeof MetricsSchema;
  readonly chart: typeof ChartSchema;
  readonly flow: typeof FlowSchema;
  readonly timeline: typeof TimelineSchema;
  readonly graph: typeof GraphSchema;
  readonly offers: typeof OffersBlockSchema;
  readonly benchmark: typeof TextBenchBlockSchema;
  readonly bench: typeof BenchBlockSchema;
  readonly mockup: typeof MockupSchema;
} = {
  callout: CalloutSchema,
  metrics: MetricsSchema,
  chart: ChartSchema,
  flow: FlowSchema,
  timeline: TimelineSchema,
  graph: GraphSchema,
  offers: OffersBlockSchema,
  benchmark: TextBenchBlockSchema,
  bench: BenchBlockSchema,
  mockup: MockupSchema,
};

/** Union of the built-in document data block fence names. */
export type DocumentBlockName = keyof typeof DOCUMENT_BLOCK_SCHEMAS;

/** Failure payload returned when a document data block cannot be parsed or validated. */
export interface DocumentBlockFailure {
  readonly ok: false;
  readonly kind: 'unknown' | 'not-json' | 'invalid';
  readonly detail: string;
  readonly reason: string;
}

/** Narrowed success union for the built-in document data blocks. */
export type BuiltinDocumentBlockSuccess =
  | { readonly ok: true; readonly lang: 'callout'; readonly data: Callout }
  | { readonly ok: true; readonly lang: 'metrics'; readonly data: Metrics }
  | { readonly ok: true; readonly lang: 'chart'; readonly data: Chart }
  | { readonly ok: true; readonly lang: 'flow'; readonly data: Flow }
  | { readonly ok: true; readonly lang: 'timeline'; readonly data: Timeline }
  | { readonly ok: true; readonly lang: 'graph'; readonly data: Graph }
  | { readonly ok: true; readonly lang: 'offers'; readonly data: OffersBlock }
  | { readonly ok: true; readonly lang: 'benchmark'; readonly data: TextBenchBlock }
  | { readonly ok: true; readonly lang: 'bench'; readonly data: BenchBlock }
  | { readonly ok: true; readonly lang: 'mockup'; readonly data: Mockup };

/** Success payload for a caller-supplied extra block schema. */
export interface ExtraDocumentBlockSuccess {
  readonly ok: true;
  readonly lang: string;
  readonly data: unknown;
}

/** Discriminated verdict for `readDocumentBlock(lang, code)` on built-in blocks. */
export type DocumentBlockVerdict = BuiltinDocumentBlockSuccess | DocumentBlockFailure;

/** Verdict for `readDocumentBlock(lang, code, extraSchemas)` supporting extension blocks. */
export type ExtendedDocumentBlockVerdict =
  BuiltinDocumentBlockSuccess | ExtraDocumentBlockSuccess | DocumentBlockFailure;

/** Single validation finding produced while scanning a Markdown document. */
export interface DocumentBlockFinding {
  readonly line: number;
  readonly lang: string;
  readonly message: string;
}

const RETIRED_BASE_PREFIX = 'base-';

/** Whether a fence language is one of the built-in document data blocks. */
export function isKnownDocumentBlock(lang: string): lang is DocumentBlockName {
  return Object.hasOwn(DOCUMENT_BLOCK_SCHEMAS, lang);
}

/** Collect dotted paths of input object keys silently stripped by Zod schema parsing. */
function droppedFields(raw: unknown, parsed: unknown, currentPath = ''): string[] {
  if (Array.isArray(raw)) {
    return Array.isArray(parsed)
      ? raw.flatMap((item, index) =>
          droppedFields(
            item,
            parsed[index],
            currentPath === '' ? String(index) : `${currentPath}.${index}`,
          ),
        )
      : [];
  }
  if (raw === null || typeof raw !== 'object') return [];
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const known = new Map<string, unknown>(Object.entries(parsed));
  return Object.entries(raw).flatMap(([key, value]) => {
    const at = currentPath === '' ? key : `${currentPath}.${key}`;
    return known.has(key) ? droppedFields(value, known.get(key), at) : [at];
  });
}

function formatSchemaIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.join('.') || '(root)'} — ${issue.message}`)
    .join('; ');
}

function failInvalid(detail: string): DocumentBlockFailure {
  return {
    ok: false,
    kind: 'invalid',
    detail,
    reason: `does not match the block schema: ${detail}`,
  };
}

function parseRawWithSchema<L extends string, T>(
  lang: L,
  schema: z.ZodType<T>,
  raw: unknown,
): { readonly ok: true; readonly lang: L; readonly data: T } | DocumentBlockFailure {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return failInvalid(formatSchemaIssues(parsed.error.issues));
  const dropped = droppedFields(raw, parsed.data);
  if (dropped.length > 0) {
    return failInvalid(`${dropped.join(', ')} — unknown field in block schema`);
  }
  return { ok: true, lang, data: parsed.data };
}

/** The one block whose text is not JSON. It is returned as it was written. */
function readMockup(html: string): BuiltinDocumentBlockSuccess | DocumentBlockFailure {
  const detail = mockupRefusal(html);
  if (detail === null) return { ok: true, lang: 'mockup', data: html };
  return { ok: false, kind: 'invalid', detail, reason: `cannot be drawn: ${detail}` };
}

function parseBuiltinBlock(
  lang: Exclude<DocumentBlockName, 'mockup'>,
  raw: unknown,
): BuiltinDocumentBlockSuccess | DocumentBlockFailure {
  switch (lang) {
    case 'callout':
      return parseRawWithSchema(lang, CalloutSchema, raw);
    case 'metrics':
      return parseRawWithSchema(lang, MetricsSchema, raw);
    case 'chart':
      return parseRawWithSchema(lang, ChartSchema, raw);
    case 'flow':
      return parseRawWithSchema(lang, FlowSchema, raw);
    case 'timeline':
      return parseRawWithSchema(lang, TimelineSchema, raw);
    case 'graph':
      return parseRawWithSchema(lang, GraphSchema, raw);
    case 'offers':
      return parseRawWithSchema(lang, OffersBlockSchema, raw);
    case 'benchmark':
      return parseRawWithSchema(lang, TextBenchBlockSchema, raw);
    case 'bench':
      return parseRawWithSchema(lang, BenchBlockSchema, raw);
  }
}

function parseJsonPayload(
  code: string,
): { readonly ok: true; readonly raw: unknown } | DocumentBlockFailure {
  try {
    return { ok: true, raw: JSON.parse(code) };
  } catch (error) {
    // tolerates: malformed JSON inside a fenced block is surfaced as a structured not-json verdict.
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, kind: 'not-json', detail, reason: `not JSON: ${detail}` };
  }
}

type ExtraSchemas = Readonly<Record<string, z.ZodType>>;

/** `earlier` is for a reader: a block of an earlier version is taken as it is written now. */
function judgeDocumentBlock(
  lang: string,
  code: string,
  extraSchemas: ExtraSchemas | undefined,
  earlier: 'translated' | 'refused',
): ExtendedDocumentBlockVerdict {
  if (isKnownDocumentBlock(lang)) {
    if (lang === 'mockup') return readMockup(code);
    const json = parseJsonPayload(code);
    if (!json.ok) return json;
    const isTranslated = lang === 'chart' && earlier === 'translated';
    return parseBuiltinBlock(lang, isTranslated ? chartAsWrittenNow(json.raw) : json.raw);
  }
  const extraSchema =
    extraSchemas !== undefined && Object.hasOwn(extraSchemas, lang)
      ? extraSchemas[lang]
      : undefined;
  if (extraSchema !== undefined) {
    const json = parseJsonPayload(code);
    if (!json.ok) return json;
    return parseRawWithSchema(lang, extraSchema, json.raw);
  }
  const knownNames = [
    ...Object.keys(DOCUMENT_BLOCK_SCHEMAS),
    ...(extraSchemas === undefined
      ? []
      : Object.keys(extraSchemas).filter(
          (name) => !Object.hasOwn(DOCUMENT_BLOCK_SCHEMAS, name),
        )),
  ];
  const detail = knownNames.join(', ');
  if (lang.startsWith(RETIRED_BASE_PREFIX)) {
    const replacement = lang.slice(RETIRED_BASE_PREFIX.length);
    const knownReplacement =
      isKnownDocumentBlock(replacement) ||
      (extraSchemas !== undefined && Object.hasOwn(extraSchemas, replacement));
    return {
      ok: false,
      kind: 'unknown',
      detail,
      reason: knownReplacement
        ? `retired block name "${lang}" — use "${replacement}" instead`
        : `retired "base-" prefix on "${lang}" — remove the "base-" prefix (known blocks: ${detail})`,
    };
  }
  return {
    ok: false,
    kind: 'unknown',
    detail,
    reason: `unknown block — known blocks: ${detail}`,
  };
}

/**
 * Read one fenced document data block to show it.
 * `mockup` is a piece of HTML and is returned as its text; every other block is strict JSON.
 * Rejects malformed JSON, Zod schema violations, and any extra fields dropped during parsing. A block that an
 * earlier version accepted is returned as it is written now; `checkDocumentBlocks` refuses it in a document.
 */
export function readDocumentBlock(lang: string, code: string): DocumentBlockVerdict;
export function readDocumentBlock(
  lang: string,
  code: string,
  extraSchemas: ExtraSchemas,
): ExtendedDocumentBlockVerdict;
export function readDocumentBlock(
  lang: string,
  code: string,
  extraSchemas?: ExtraSchemas,
): ExtendedDocumentBlockVerdict {
  return judgeDocumentBlock(lang, code, extraSchemas, 'translated');
}

/**
 * Blocks that belong to the answer of an agent. A program draws them there and sends back what was
 * chosen; a document is only read, so the block would stand in it as its source.
 */
const ANSWER_BLOCKS: Readonly<Record<string, string>> = {
  question:
    'a question is asked in the answer of an agent, and nobody can answer it in a document — write the options as text or a table',
};

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/;

function closingFencePattern(marker: string): RegExp {
  const char = marker[0] ?? '`';
  return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`);
}

/**
 * Scan a Markdown document for built-in document data blocks, any declared `extraSchemas`
 * blocks, retired `base-*` fences (which are always refused with their replacement name) and blocks
 * that belong to an answer and not to a document.
 * Fences nested inside a longer outer fence (such as 4-backtick documentation examples) are skipped.
 */
export function checkDocumentBlocks(
  markdown: string,
  extraSchemas?: Readonly<Record<string, z.ZodType>>,
): DocumentBlockFinding[] {
  const findings: DocumentBlockFinding[] = [];
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const open = FENCE_OPEN.exec(lines[index] ?? '');
    if (!open) continue;
    const marker = open[2] ?? '';
    const info = open[3] ?? '';
    if (marker.startsWith('`') && info.includes('`')) continue;
    const lang = info.trim().split(/\s+/u)[0] ?? '';
    const closing = closingFencePattern(marker);
    let end = index + 1;
    while (end < lines.length && !closing.test(lines[end] ?? '')) end += 1;
    const isRetiredPrefix = lang.startsWith(RETIRED_BASE_PREFIX);
    const isDeclared = extraSchemas !== undefined && Object.hasOwn(extraSchemas, lang);
    const answerOnly =
      !isDeclared && Object.hasOwn(ANSWER_BLOCKS, lang) ? ANSWER_BLOCKS[lang] : undefined;
    if (answerOnly !== undefined)
      findings.push({ line: index + 1, lang, message: answerOnly });
    if (isKnownDocumentBlock(lang) || isRetiredPrefix || isDeclared) {
      if (isRetiredPrefix) {
        const verdict = judgeDocumentBlock(lang, '', extraSchemas, 'refused');
        if (!verdict.ok) {
          findings.push({ line: index + 1, lang, message: verdict.reason });
        }
      } else if (end >= lines.length) {
        findings.push({ line: index + 1, lang, message: 'unclosed block fence' });
      } else {
        const body = lines.slice(index + 1, end).join('\n');
        const verdict = judgeDocumentBlock(lang, body, extraSchemas, 'refused');
        if (!verdict.ok) {
          findings.push({ line: index + 1, lang, message: verdict.reason });
        }
      }
    }
    index = end;
  }
  return findings;
}

/** Export JSON Schema definitions for every built-in document data block (plus optional extra schemas). */
export function exportDocumentBlockJsonSchemas(
  extraSchemas?: Readonly<Record<string, z.ZodType>>,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [lang, schema] of Object.entries(DOCUMENT_BLOCK_SCHEMAS)) {
    result[lang] = z.toJSONSchema(schema, { unrepresentable: 'any' });
  }
  if (extraSchemas !== undefined) {
    for (const [lang, schema] of Object.entries(extraSchemas)) {
      if (!Object.hasOwn(result, lang)) {
        result[lang] = z.toJSONSchema(schema, { unrepresentable: 'any' });
      }
    }
  }
  return result;
}
