import { z } from 'zod';
import type { ReleaseProbe, ReleaseProbeAttemptDetail } from '../contract/adapters.ts';
import { ReleaseProbePhaseSchema } from '../contract/probe-phase.ts';
import { transientTransportFailure } from '../release/probe-failure.ts';

const HttpUrlSchema = z.url().refine(
  (value) => {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  },
  { error: 'Expected an HTTP(S) URL' },
);

const TELEGRAM_REQUEST_TIMEOUT_MS = 10_000;
const TELEGRAM_RETRY_BACKOFF_MS = [250, 750];
/*
 * Every declared attempt must be executable. The envelope includes all request
 * timeouts, both backoffs and bounded scheduler overhead; a retry policy whose
 * budget expires during attempt one is not a retry policy.
 */
const TELEGRAM_RETRY = {
  maxAttempts: 3,
  backoffMs: TELEGRAM_RETRY_BACKOFF_MS,
  budgetMs:
    TELEGRAM_REQUEST_TIMEOUT_MS * 3 +
    TELEGRAM_RETRY_BACKOFF_MS.reduce((sum, delay) => sum + delay, 0) +
    1_000,
};

export function createTelegramProbe(input: {
  id: string;
  dependsOn?: string[];
  tokenEnv: string;
  apiRoot?: string;
  apiRootEnv?: string;
  phase: ReleaseProbe['phase'];
  requirement: 'required' | 'optional';
}): ReleaseProbe {
  const config = z
    .strictObject({
      id: z.string().min(1),
      dependsOn: z.array(z.string().min(1)).default([]),
      tokenEnv: z.string().min(1),
      apiRoot: HttpUrlSchema.optional(),
      apiRootEnv: z.string().min(1).optional(),
      phase: ReleaseProbePhaseSchema,
      requirement: z.enum(['required', 'optional']),
    })
    .superRefine((value, ctx) => {
      if (value.apiRoot && value.apiRootEnv) {
        ctx.addIssue({
          code: 'custom',
          path: ['apiRoot'],
          message: 'Telegram probe accepts apiRoot or apiRootEnv, not both',
        });
      }
      /*
       * No implicit public endpoint. A consumer running a local Bot API and
       * forgetting to say so would otherwise have its release verified against
       * a service it does not actually deploy against.
       */
      if (!value.apiRoot && !value.apiRootEnv) {
        ctx.addIssue({
          code: 'custom',
          path: ['apiRoot'],
          message: 'Telegram probe requires apiRoot or apiRootEnv',
        });
      }
    })
    .parse(input);
  return {
    id: config.id,
    dependsOn: config.dependsOn,
    phase: config.phase,
    retry: TELEGRAM_RETRY,
    availability: {
      environmentNames: [config.tokenEnv, config.apiRootEnv].filter(
        (name): name is string => Boolean(name),
      ),
      requirement: config.requirement,
      remediation: `Configure ${[config.tokenEnv, config.apiRootEnv].filter(Boolean).join(' and ')} in the release environment`,
    },
    async verify(context): Promise<ReleaseProbeAttemptDetail | undefined> {
      const token = context.environment[config.tokenEnv];
      if (!token) throw new Error(`Required probe env is missing: ${config.tokenEnv}`);
      const configuredRoot = config.apiRootEnv
        ? context.environment[config.apiRootEnv]
        : config.apiRoot;
      if (config.apiRootEnv && !configuredRoot) {
        throw new Error(`Required probe env is missing: ${config.apiRootEnv}`);
      }
      const apiRoot = HttpUrlSchema.parse(configuredRoot);
      const endpoint = new URL(`/bot${token}/getMe`, apiRoot);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          signal: AbortSignal.timeout(TELEGRAM_REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw transientTransportFailure({
          message: 'Telegram getMe request failed',
          cause: error,
        });
      }
      const body: unknown = await response.json();
      const result = z.object({ ok: z.literal(true) }).safeParse(body);
      if (!response.ok || !result.success) {
        throw new Error(`Telegram getMe failed with HTTP ${response.status}`);
      }
      /* Verified, with nothing further to report about the attempt. */
      return undefined;
    },
  };
}
