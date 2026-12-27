import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseProbe, ReleaseProbeAttemptDetail } from '../contract/adapters.ts';
import { RequestHeadersSchema } from '../contract/http-headers.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import {
  fetchProbeResponse,
  ProbeJsonRequestFields,
  ProbeTlsOptionsSchema,
  readJsonResponse,
  readProbeBody,
  refineProbeTlsUrl,
  refineTemporaryStatuses,
  resolveProbeTlsInit,
} from './http-response.ts';
import { redactRequestFailure } from './request-headers.ts';

const TRANSIENT_RETRY = { maxAttempts: 3, backoffMs: [250, 750], budgetMs: 3_000 };

const PrimitiveSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

function getJsonPath(value: unknown, dottedPath: string): unknown {
  let current = value;
  for (const segment of dottedPath.split('.')) {
    if (!current || typeof current !== 'object' || !(segment in current)) {
      throw new Error(`JSON response has no path: ${dottedPath}`);
    }
    current = Reflect.get(current, segment);
  }
  return current;
}

export async function assertHttpOk(url: string): Promise<Response> {
  const response = await fetchProbeResponse(url);
  if (!response.ok) throw new Error(`${url} returned ${response.status}`);
  return response;
}

/** A body excerpt long enough to recognise the page, short enough to read. */
function excerpt(body: string): string {
  const collapsed = body.replace(/\s+/gu, ' ').trim();
  return collapsed.length > 200 ? `${collapsed.slice(0, 200)}…` : collapsed;
}

/**
 * A body that is a web page where a web page was not asked for.
 *
 * The failure this recognises keeps the status honest and substitutes the body:
 * an edge that serves an outage page through `error_page` declared at server
 * level sends that HTML to documents *and* to technical resources alike, so a
 * request for an image comes back `502` — the correct status — with
 * `content-type: text/html` and a full page inside. A probe watching the status
 * is green, because the status is exactly what it should be.
 *
 * Recognised by the opening of the document rather than by scanning for tags
 * anywhere: a JSON payload legitimately contains `<html>` as a string value,
 * and refusing that would make the check something projects work around.
 */
const MARKUP_OPENING = /^\uFEFF?\s*<(?:!doctype\s+html|html[\s>]|\?xml)/iu;

function looksLikeMarkup(body: string): boolean {
  return MARKUP_OPENING.test(body);
}

/**
 * The status code proves a server answered; it does not prove the answer was
 * ours. A project serving anything but JSON — an outage page, `robots.txt`, a
 * sitemap, server-rendered HTML — could assert nothing about content, so that
 * evidence lived in a repository test: a claim about configuration, not about
 * the running server.
 *
 * Every content field is optional and additive: a probe that declares none
 * behaves exactly as before. Header expectations match a substring of the
 * received value because real headers are directive lists
 * (`no-store, max-age=0`); naming the whole value asserts the whole value, and
 * a declared content type is one of these — there is deliberately no second
 * field for it, because two ways to say one thing eventually disagree.
 *
 * The two that follow exist because a wrong answer can arrive with a right
 * status. `bodyIsNotMarkup` catches the substituted page. `requireNonEmptyBody`
 * catches a `200` with nothing in it — a proxy whose write to its temporary
 * file was cut short sends the status ahead of the body.
 *
 * There is deliberately no `content-length` comparison. It was written, and
 * then measured: served a response whose declared length exceeds the bytes that
 * follow, `fetch` throws rather than returning a short body, so the comparison
 * could never have fired. Truncation therefore already stops a release — as a
 * transport failure, after the retries a transport failure deserves — and a
 * field that reads like a check while being unreachable is worse than its
 * absence.
 */
export function createHttpProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  requestHeaders?: Record<string, string>;
  tls?: { serverName?: string; certificateAuthorityFile?: string };
  redirect?: 'follow' | 'manual';
  expectedStatus: number;
  bodyIncludes?: string[];
  expectedHeaders?: Record<string, string>;
  /** Refuse a body that opens as an HTML or XML document. */
  bodyIsNotMarkup?: boolean;
  /** Refuse a body of zero length, whatever the status said. */
  requireNonEmptyBody?: boolean;
  phase: ReleaseProbe['phase'];
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      url: z.url(),
      requestHeaders: RequestHeadersSchema.optional(),
      tls: ProbeTlsOptionsSchema.optional(),
      redirect: z.enum(['follow', 'manual']).optional(),
      expectedStatus: z.number().int().min(100).max(599),
      bodyIncludes: z.array(z.string().min(1)).default([]),
      expectedHeaders: z.record(z.string().min(1), z.string().min(1)).default({}),
      bodyIsNotMarkup: z.boolean().default(false),
      requireNonEmptyBody: z.boolean().default(false),
      phase: ReleaseProbePhaseSchema,
    })
    .superRefine(refineProbeTlsUrl)
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: TRANSIENT_RETRY,
    async verify(): Promise<ReleaseProbeAttemptDetail | undefined> {
      try {
        const tlsInit = await resolveProbeTlsInit(config.tls);
        const response = await fetchProbeResponse(config.url, {
          headers: config.requestHeaders,
          ...(config.redirect ? { redirect: config.redirect } : {}),
          ...tlsInit,
        });
        if (response.status !== config.expectedStatus) {
          throw new Error(
            `${config.id} returned ${response.status}, expected ${config.expectedStatus}`,
          );
        }
        for (const [header, expected] of Object.entries(config.expectedHeaders)) {
          const received = response.headers.get(header);
          if (received === null) {
            throw new Error(
              `${config.id} response has no ${header} header, expected to contain "${expected}"`,
            );
          }
          if (!received.toLowerCase().includes(expected.toLowerCase())) {
            throw new Error(
              `${config.id} header ${header} is "${received}", expected to contain "${expected}"`,
            );
          }
        }
        const readsBody =
          config.bodyIncludes.length > 0 ||
          config.bodyIsNotMarkup ||
          config.requireNonEmptyBody;
        if (!readsBody) return;
        /* Bytes, so "empty" means no octets rather than no characters. */
        const bytes = await readProbeBody(config.id, response);
        const body = new TextDecoder().decode(bytes);
        if (config.requireNonEmptyBody && bytes.byteLength === 0) {
          throw new Error(
            `${config.id} answered ${response.status} with an empty body; a status can be sent ahead of a body that never arrives`,
          );
        }
        if (config.bodyIsNotMarkup && looksLikeMarkup(body)) {
          throw new Error(
            `${config.id} answered ${response.status} with ${response.headers.get('content-type') ?? 'no content type'} and a document body where markup was not expected; received: ${excerpt(body)}`,
          );
        }
        for (const fragment of config.bodyIncludes) {
          if (body.includes(fragment)) continue;
          throw new Error(
            `${config.id} body does not contain "${fragment}"; received: ${excerpt(body)}`,
          );
        }
      } catch (error) {
        throw redactRequestFailure(error, Object.values(config.requestHeaders ?? {}));
      }
    },
  };
}

export function createJsonProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  requestHeaders?: Record<string, string>;
  tls?: { serverName?: string; certificateAuthorityFile?: string };
  expectedStatus: number;
  expectedNull?: boolean;
  releasePath?: string;
  isoDatePaths?: string[];
  equals?: Record<string, string | number | boolean | null>;
  process?: string;
  temporaryStatuses?: number[];
  retry?: { maxAttempts: number; backoffMs: number[]; budgetMs: number };
  phase: ReleaseProbe['phase'];
}): ReleaseProbe {
  const config = ProbeJsonRequestFields.extend({
    dependsOn: z.array(z.string().min(1)).default([]),
    expectedNull: z.boolean().optional(),
    releasePath: z.string().min(1).optional(),
    isoDatePaths: z.array(z.string().min(1)).optional(),
    equals: z.record(z.string(), PrimitiveSchema).optional(),
    process: z.string().min(1).optional(),
    retry: z
      .strictObject({
        maxAttempts: z.number().int().min(2).max(100),
        backoffMs: z.array(z.number().int().nonnegative()).max(99),
        budgetMs: z.number().int().positive().max(300_000),
      })
      .optional(),
    phase: ReleaseProbePhaseSchema,
  })
    .superRefine((value, context) => {
      refineTemporaryStatuses(value, context);
      refineProbeTlsUrl(value, context);
      if (value.temporaryStatuses.length > 0 !== Boolean(value.retry)) {
        context.addIssue({
          code: 'custom',
          path: ['temporaryStatuses'],
          message: 'temporaryStatuses and retry must be declared together',
        });
      }
      if (value.temporaryStatuses.length > 0 && value.phase === 'pre-activation') {
        context.addIssue({
          code: 'custom',
          path: ['temporaryStatuses'],
          message: 'temporary startup statuses require post-activation or public phase',
        });
      }
      if (value.retry && value.retry.backoffMs.length !== value.retry.maxAttempts - 1) {
        context.addIssue({
          code: 'custom',
          path: ['retry', 'backoffMs'],
          message: 'retry backoffMs must name one delay between every attempt',
        });
      }
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: config.retry ?? TRANSIENT_RETRY,
    ...(config.process ? { process: config.process } : {}),
    async verify(context) {
      try {
        const { json, responseStatus } = await readJsonResponse(config);
        if (config.expectedNull) {
          z.null().parse(json);
          return { responseStatus };
        }
        if (config.releasePath) {
          const release = z.string().min(7).parse(getJsonPath(json, config.releasePath));
          const expectedSha = config.process
            ? context.processBindings[config.process]?.sha
            : context.sha;
          if (!expectedSha) {
            throw new Error(`${config.id} process binding is missing: ${config.process}`);
          }
          if (!expectedSha.startsWith(release)) {
            throw new Error(`${config.id} release mismatch: ${release}`);
          }
        }
        for (const isoDatePath of config.isoDatePaths ?? []) {
          UtcInstantSchema.parse(getJsonPath(json, isoDatePath));
        }
        for (const [jsonPath, expected] of Object.entries(config.equals ?? {})) {
          const actual = getJsonPath(json, jsonPath);
          if (actual !== expected) {
            throw new Error(
              `${config.id} ${jsonPath} mismatch: expected ${String(expected)}, received ${String(actual)}`,
            );
          }
        }
        return { responseStatus };
      } catch (error) {
        throw redactRequestFailure(error, Object.values(config.requestHeaders ?? {}));
      }
    },
  };
}
