import { z } from 'zod';
import { type BenchBlock, BenchBlockSchema } from './bench.ts';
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

/** Canonical map from built-in `base-*` fence language to its Zod schema. */
export const DOCUMENT_BLOCK_SCHEMAS: {
  readonly 'base-callout': typeof CalloutSchema;
  readonly 'base-metrics': typeof MetricsSchema;
  readonly 'base-flow': typeof FlowSchema;
  readonly 'base-timeline': typeof TimelineSchema;
  readonly 'base-graph': typeof GraphSchema;
  readonly 'base-offers': typeof OffersBlockSchema;
  readonly 'base-benchmark': typeof TextBenchBlockSchema;
  readonly 'base-bench': typeof BenchBlockSchema;
} = {
  'base-callout': CalloutSchema,
  'base-metrics': MetricsSchema,
  'base-flow': FlowSchema,
  'base-timeline': TimelineSchema,
  'base-graph': GraphSchema,
  'base-offers': OffersBlockSchema,
  'base-benchmark': TextBenchBlockSchema,
  'base-bench': BenchBlockSchema,
};

/** Union of all eight built-in `base-*` document data block fence names. */
export type DocumentBlockName = keyof typeof DOCUMENT_BLOCK_SCHEMAS;

/** Failure payload returned when a document data block cannot be parsed or validated. */
export interface DocumentBlockFailure {
  readonly ok: false;
  readonly kind: 'unknown' | 'not-json' | 'invalid';
  readonly detail: string;
  readonly reason: string;
}

/** Narrowed success union for the eight built-in `base-*` document data blocks. */
export type BuiltinDocumentBlockSuccess =
  | { readonly ok: true; readonly lang: 'base-callout'; readonly data: Callout }
  | { readonly ok: true; readonly lang: 'base-metrics'; readonly data: Metrics }
  | { readonly ok: true; readonly lang: 'base-flow'; readonly data: Flow }
  | { readonly ok: true; readonly lang: 'base-timeline'; readonly data: Timeline }
  | { readonly ok: true; readonly lang: 'base-graph'; readonly data: Graph }
  | { readonly ok: true; readonly lang: 'base-offers'; readonly data: OffersBlock }
  | { readonly ok: true; readonly lang: 'base-benchmark'; readonly data: TextBenchBlock }
  | { readonly ok: true; readonly lang: 'base-bench'; readonly data: BenchBlock };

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

/** Whether a fence language belongs to the `base-*` document data block namespace. */
export function isBaseBlock(lang: string): boolean {
  return lang.startsWith('base-');
}

/** Whether a fence language is one of the eight built-in `base-*` blocks. */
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

function parseBuiltinBlock(
  lang: DocumentBlockName,
  raw: unknown,
): BuiltinDocumentBlockSuccess | DocumentBlockFailure {
  switch (lang) {
    case 'base-callout':
      return parseRawWithSchema(lang, CalloutSchema, raw);
    case 'base-metrics':
      return parseRawWithSchema(lang, MetricsSchema, raw);
    case 'base-flow':
      return parseRawWithSchema(lang, FlowSchema, raw);
    case 'base-timeline':
      return parseRawWithSchema(lang, TimelineSchema, raw);
    case 'base-graph':
      return parseRawWithSchema(lang, GraphSchema, raw);
    case 'base-offers':
      return parseRawWithSchema(lang, OffersBlockSchema, raw);
    case 'base-benchmark':
      return parseRawWithSchema(lang, TextBenchBlockSchema, raw);
    case 'base-bench':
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

/**
 * Strictly parse and validate one fenced document data block.
 * Rejects malformed JSON, Zod schema violations, and any extra fields dropped during parsing.
 */
export function readDocumentBlock(lang: string, code: string): DocumentBlockVerdict;
export function readDocumentBlock(
  lang: string,
  code: string,
  extraSchemas: Readonly<Record<string, z.ZodType>>,
): ExtendedDocumentBlockVerdict;
export function readDocumentBlock(
  lang: string,
  code: string,
  extraSchemas?: Readonly<Record<string, z.ZodType>>,
): ExtendedDocumentBlockVerdict {
  if (isKnownDocumentBlock(lang)) {
    const json = parseJsonPayload(code);
    if (!json.ok) return json;
    return parseBuiltinBlock(lang, json.raw);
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
  return {
    ok: false,
    kind: 'unknown',
    detail,
    reason: `unknown block — known blocks: ${detail}`,
  };
}

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})([^\r\n]*)$/;

function closingFencePattern(marker: string): RegExp {
  const char = marker[0] ?? '`';
  return new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`);
}

/**
 * Scan a Markdown document for `base-*` (and any `extraSchemas`) fenced blocks.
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
    const shouldCheck =
      isBaseBlock(lang) ||
      (extraSchemas !== undefined && Object.hasOwn(extraSchemas, lang));
    if (shouldCheck) {
      if (end >= lines.length) {
        findings.push({ line: index + 1, lang, message: 'unclosed block fence' });
      } else {
        const body = lines.slice(index + 1, end).join('\n');
        const verdict =
          extraSchemas === undefined
            ? readDocumentBlock(lang, body)
            : readDocumentBlock(lang, body, extraSchemas);
        if (!verdict.ok) {
          findings.push({ line: index + 1, lang, message: verdict.reason });
        }
      }
    }
    index = end;
  }
  return findings;
}

/** Export JSON Schema definitions for every built-in `base-*` block (plus optional extra schemas). */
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
