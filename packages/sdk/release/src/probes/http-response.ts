import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { RequestHeadersSchema } from '../contract/http-headers.ts';
import {
  ReleaseProbeFailure,
  semanticProbeFailure,
  transientReadinessFailure,
  transientTransportFailure,
} from '../release/probe-failure.ts';
import { redactRequestFailure } from './request-headers.ts';

/** TLS handshake overrides for HTTPS probes (for example SNI over a node loopback listener or a private CA). */
export const ProbeTlsOptionsSchema = z
  .strictObject({
    /** Hostname for TLS SNI and certificate identity verification; defaults to the URL host. */
    serverName: z
      .string()
      .regex(
        /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu,
        'TLS serverName must be a DNS hostname',
      )
      .optional(),
    /** Path to a PEM certificate authority bundle when the certificate is not issued by a system root. */
    certificateAuthorityFile: z.string().startsWith('/').optional(),
  })
  .refine(
    (value) =>
      value.serverName !== undefined || value.certificateAuthorityFile !== undefined,
    {
      error: 'tls options must declare serverName, certificateAuthorityFile, or both',
    },
  );

type ProbeTlsOptions = z.infer<typeof ProbeTlsOptionsSchema>;

/** TLS overrides belong only to HTTPS requests. */
export function refineProbeTlsUrl(
  value: { url: string; tls?: ProbeTlsOptions },
  context: z.RefinementCtx,
): void {
  if (!value.tls) return;
  if (new URL(value.url).protocol !== 'https:') {
    context.addIssue({
      code: 'custom',
      path: ['tls'],
      message: 'tls options require an https:// URL',
    });
  }
}

/** Resolved TLS handshake options forwarded to `fetch`. */
interface ProbeTlsInit {
  tls: { serverName?: string; ca?: string };
}

/** Loads any declared CA bundle and returns the fetch TLS init block, failing closed as configuration. */
export async function resolveProbeTlsInit(
  tls: ProbeTlsOptions | undefined,
): Promise<ProbeTlsInit | undefined> {
  if (!tls) return undefined;
  const ca = tls.certificateAuthorityFile
    ? await readFile(tls.certificateAuthorityFile, 'utf8').catch((error: unknown) => {
        throw new ReleaseProbeFailure(
          'configuration',
          `TLS certificate authority file could not be read: ${tls.certificateAuthorityFile}`,
          { cause: error },
        );
      })
    : undefined;
  /*
   * A declared bundle without a certificate in it would be dropped by `fetch`, and the probe would
   * trust the system roots instead of the one authority it named: refused as configuration.
   */
  if (ca !== undefined && !ca.includes('-----BEGIN CERTIFICATE-----'))
    throw new ReleaseProbeFailure(
      'configuration',
      `TLS certificate authority file holds no PEM certificate: ${tls.certificateAuthorityFile}`,
    );
  return {
    tls: {
      ...(tls.serverName ? { serverName: tls.serverName } : {}),
      ...(ca === undefined ? {} : { ca }),
    },
  };
}

/** One request of one probe attempt: long enough for a slow start, short of a hung release. */
const PROBE_REQUEST_TIMEOUT_MS = 10_000;

/** `Retry-After` as delay-seconds or as an HTTP date; anything else says nothing. */
function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get('retry-after');
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return undefined;
  return Math.max(0, instant - Date.now());
}

/** A request that did not complete is a transport failure, which the engine may retry. */
export async function fetchProbeResponse(
  url: string,
  init?: Omit<RequestInit, 'signal'> & Partial<ProbeTlsInit>,
  deadline?: AbortSignal,
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: deadline ?? AbortSignal.timeout(PROBE_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw transientTransportFailure({
      message: `HTTP request failed: ${url}`,
      cause: error,
    });
  }
}

/**
 * The body of a response whose status line has already arrived.
 *
 * A body cut short — a declared length the server never sends, a connection dropped mid-body —
 * makes the read throw. That is the request not completing, so it is a transport failure with the
 * status that did arrive, not a verdict about the body.
 */
export async function readProbeBody(id: string, response: Response): Promise<Uint8Array> {
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw transientTransportFailure({
      message: `${id} response was interrupted`,
      cause: error,
      responseStatus: response.status,
    });
  }
}

/** The fields of one JSON request; a probe that makes it extends them with its own. */
export const ProbeJsonRequestFields = z.strictObject({
  id: z.string().min(1),
  url: z.url(),
  requestHeaders: RequestHeadersSchema.optional(),
  tls: ProbeTlsOptionsSchema.optional(),
  expectedStatus: z.number().int().min(100).max(599),
  temporaryStatuses: z.array(z.number().int().min(100).max(599)).max(16).default([]),
});

type ProbeJsonRequest = z.infer<typeof ProbeJsonRequestFields>;

/** A temporary status is named once and is never the status that means success. */
export function refineTemporaryStatuses(
  value: Pick<ProbeJsonRequest, 'expectedStatus' | 'temporaryStatuses'>,
  context: z.RefinementCtx,
): void {
  if (new Set(value.temporaryStatuses).size !== value.temporaryStatuses.length) {
    context.addIssue({
      code: 'custom',
      path: ['temporaryStatuses'],
      message: 'temporaryStatuses must be unique',
    });
  }
  if (value.temporaryStatuses.includes(value.expectedStatus)) {
    context.addIssue({
      code: 'custom',
      path: ['temporaryStatuses'],
      message: 'expectedStatus cannot also be temporary',
    });
  }
}

const ReadProbeJsonInputSchema = ProbeJsonRequestFields.superRefine((value, context) => {
  refineTemporaryStatuses(value, context);
  refineProbeTlsUrl(value, context);
});

/** What one attempt read: the parsed body and the status it arrived with. */
interface ProbeJsonResponse {
  json: unknown;
  responseStatus: number;
}

/** The read itself, for a caller that validated its declaration once, when it was made. */
export async function readJsonResponse(
  request: ProbeJsonRequest,
): Promise<ProbeJsonResponse> {
  const tlsInit = await resolveProbeTlsInit(request.tls);
  const response = await fetchProbeResponse(request.url, {
    headers: request.requestHeaders,
    ...tlsInit,
  });
  const responseStatus = response.status;
  if (responseStatus !== request.expectedStatus) {
    if (request.temporaryStatuses.includes(responseStatus)) {
      const retryDelay = retryAfterMs(response);
      throw transientReadinessFailure({
        message: `${request.id} returned temporary startup status ${responseStatus}`,
        responseStatus,
        ...(retryDelay === undefined ? {} : { retryAfterMs: retryDelay }),
      });
    }
    throw semanticProbeFailure({
      message: `${request.id} returned ${responseStatus}, expected ${request.expectedStatus}`,
      responseStatus,
    });
  }
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw semanticProbeFailure({
      message: `${request.id} response is not JSON`,
      responseStatus,
    });
  }
  const body = new TextDecoder().decode(await readProbeBody(request.id, response));
  try {
    return { json: JSON.parse(body), responseStatus };
  } catch (error) {
    throw semanticProbeFailure({
      message: `${request.id} response contains invalid JSON`,
      responseStatus,
      cause: error,
    });
  }
}

/**
 * One JSON request of a project's own probe, with its failure already classified.
 *
 * It makes one request per engine attempt and throws a `ReleaseProbeFailure` the engine reads: a
 * request that did not complete, or a body cut short, is `transient-transport`; a status listed in
 * `temporaryStatuses` is `transient-readiness`, carrying `Retry-After`; any other status, a body
 * that is not JSON by its content type, and JSON that does not parse are `semantic`. Whatever the
 * probe then checks in `json` is its own, and a wrong value is reported with
 * `semanticProbeFailure`. Values of `requestHeaders` never appear in a failure.
 */
export async function readProbeJson(input: {
  id: string;
  url: string;
  requestHeaders?: Record<string, string>;
  tls?: { serverName?: string; certificateAuthorityFile?: string };
  expectedStatus: number;
  temporaryStatuses?: number[];
}): Promise<ProbeJsonResponse> {
  const request = ReadProbeJsonInputSchema.parse(input);
  try {
    return await readJsonResponse(request);
  } catch (error) {
    throw redactRequestFailure(error, Object.values(request.requestHeaders ?? {}));
  }
}
