import { z } from 'zod';
import type { ReleaseProbe, ReleaseProbeAttemptDetail } from '../contract/adapters.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import { transientTransportFailure } from '../release/probe-failure.ts';
import { assertHttpOk } from './http.ts';

const TRANSIENT_RETRY = { maxAttempts: 3, backoffMs: [250, 750], budgetMs: 3_000 };

function parseHeaderTokens(value: string | null): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
}

async function assertBrowserCors(input: {
  url: string;
  origin: string;
  method: string;
  requestHeaders: string[];
  phase: ReleaseProbe['phase'];
}): Promise<void> {
  let response: Response;
  try {
    response = await fetch(input.url, {
      method: 'OPTIONS',
      headers: {
        Origin: input.origin,
        'Access-Control-Request-Method': input.method,
        'Access-Control-Request-Headers': input.requestHeaders.join(', '),
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw transientTransportFailure({
      message: `CORS request failed: ${input.url}`,
      cause: error,
    });
  }
  if (!response.ok) throw new Error(`Public CORS preflight returned ${response.status}`);
  if (response.headers.get('access-control-allow-origin') !== input.origin) {
    throw new Error('Public CORS preflight rejected the browser origin');
  }
  if (response.headers.get('access-control-allow-credentials') !== 'true') {
    throw new Error('Public CORS preflight does not allow credentials');
  }
  const allowedMethods = parseHeaderTokens(
    response.headers.get('access-control-allow-methods'),
  );
  if (!allowedMethods.has(input.method.toLowerCase())) {
    throw new Error(`Public CORS preflight does not allow ${input.method}`);
  }
  const allowedHeaders = parseHeaderTokens(
    response.headers.get('access-control-allow-headers'),
  );
  const rejectedHeader = input.requestHeaders.find(
    (header) => !allowedHeaders.has(header.toLowerCase()),
  );
  if (rejectedHeader) {
    throw new Error(`Public CORS preflight rejected ${rejectedHeader}`);
  }
}

export function createCorsProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  origin: string;
  method: string;
  requestHeaders: string[];
  phase: ReleaseProbe['phase'];
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      url: z.url(),
      origin: z.url(),
      method: z.string().min(1),
      requestHeaders: z.array(z.string().min(1)).min(1),
      phase: ReleaseProbePhaseSchema,
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: TRANSIENT_RETRY,
    async verify() {
      await assertBrowserCors(config);
      return undefined;
    },
  };
}

export function createNextAssetProbe(input: {
  id: string;
  dependsOn?: string[];
  url: string;
  phase: ReleaseProbe['phase'];
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      url: z.url(),
      phase: ReleaseProbePhaseSchema,
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: TRANSIENT_RETRY,
    async verify(): Promise<ReleaseProbeAttemptDetail | undefined> {
      const base = new URL('/', config.url);
      const html = await (await assertHttpOk(base.href)).text();
      const match = html.match(/(?:src|href)="([^"]*\/_next\/static\/[^"]+)"/);
      const asset = match?.[1];
      if (!asset) throw new Error('Public frontend has no Next static asset marker');
      await assertHttpOk(new URL(asset, base).href);
      /* Verified, with nothing further to report about the attempt. */
      return undefined;
    },
  };
}
