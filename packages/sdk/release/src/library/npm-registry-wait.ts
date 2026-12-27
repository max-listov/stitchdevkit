import { z } from 'zod';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { openRunProgress, type RunProgressSession } from '../../../src/run-progress.ts';
import { refusesRealNodeRoot } from '../../../src/run-progress-store.ts';
import {
  DEFAULT_NPM_REGISTRY,
  NpmPublicationError,
  type NpmRegistryFetch,
} from '../npm/contracts.ts';
import { encodeRegistryPackageSegment } from '../npm/package-archive.ts';
import {
  assertSameRegistryOriginUrl,
  readBoundedResponseBytes,
  VERSION_DOC_MAX_BYTES,
} from '../npm/registry-http.ts';
import type { ResolvedLibraryPackage } from './contract.ts';

export type RegistryHasVersion = (name: string, version: string) => Promise<boolean>;

/** npm showed 0.297.0 twelve minutes after its publish step ended; the wait covers that twice. */
export const NPM_VISIBILITY_TIMEOUT_MS = 30 * 60_000;

const DEFAULT_NPM_REGISTRY_ORIGIN = new URL(DEFAULT_NPM_REGISTRY).origin;

const RegistryVersionMetadataSchema = z.object({
  dist: z
    .object({
      tarball: z.string().min(1).optional(),
    })
    .optional(),
});

export const defaultRegistryFetch: NpmRegistryFetch = (url, init) => fetch(url, init);

const registryVersionUrl = (name: string, version: string): string =>
  `${DEFAULT_NPM_REGISTRY}/${encodeRegistryPackageSegment(name)}/${encodeURIComponent(version)}`;

export const namedLibraryPackages = (packages: readonly ResolvedLibraryPackage[]) =>
  packages.map((item) => `${item.name}@${item.version}`).join(', ');

export const registryHasVersion = (
  fetchImpl: NpmRegistryFetch = defaultRegistryFetch,
): RegistryHasVersion => {
  return async (name, version) => {
    const response = await fetchImpl(registryVersionUrl(name, version), {
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(30_000),
    });
    // tolerates: draining response body after status inspection.
    await response.body?.cancel().catch(() => {});
    if (response.status === 404) return false;
    if (!response.ok)
      throw new Error(
        `release-npm-unreadable: the registry answered ${response.status} for ${name}@${version}`,
      );
    return true;
  };
};

export async function allPackagesAccepted(
  packages: readonly ResolvedLibraryPackage[],
  published: RegistryHasVersion,
): Promise<boolean> {
  for (const item of packages) {
    if (!(await published(item.name, item.version))) return false;
  }
  return true;
}

async function probeRegistryArchiveServed(
  item: ResolvedLibraryPackage,
  fetchImpl: NpmRegistryFetch,
): Promise<{ served: true } | { served: false; reason: string }> {
  const id = `${item.name}@${item.version}`;
  let metaResponse: Response;
  try {
    metaResponse = await fetchImpl(registryVersionUrl(item.name, item.version), {
      method: 'GET',
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    return {
      served: false,
      reason: `${id} metadata request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  if (metaResponse.status === 404) {
    // tolerates: draining 404 metadata body before reporting pending archive.
    await metaResponse.body?.cancel().catch(() => {});
    return { served: false, reason: `${id} metadata returned HTTP 404` };
  }
  if (!metaResponse.ok) {
    // tolerates: draining non-OK metadata body before reporting pending archive.
    await metaResponse.body?.cancel().catch(() => {});
    return {
      served: false,
      reason: `${id} metadata returned HTTP ${metaResponse.status}`,
    };
  }
  let metaBytes: Uint8Array;
  try {
    metaBytes = await readBoundedResponseBytes(
      metaResponse,
      VERSION_DOC_MAX_BYTES,
      `npm version document for ${id}`,
    );
  } catch (cause) {
    if (
      cause instanceof NpmPublicationError &&
      (cause.code === 'registry-identity-mismatch' ||
        cause.code === 'registry-response-oversized')
    ) {
      throw cause;
    }
    return {
      served: false,
      reason: `${id} metadata read failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  let metaText: string;
  try {
    metaText = new TextDecoder('utf-8', { fatal: true }).decode(metaBytes);
  } catch {
    return { served: false, reason: `${id} metadata did not return valid JSON` };
  }
  const rawMeta = parseJsonOrNull(metaText);
  if (rawMeta === null) {
    return { served: false, reason: `${id} metadata did not return valid JSON` };
  }
  const parsedMeta = RegistryVersionMetadataSchema.safeParse(rawMeta);
  const tarballRaw = parsedMeta.success ? parsedMeta.data.dist?.tarball : undefined;
  if (!tarballRaw) {
    return { served: false, reason: `${id} metadata lacks dist.tarball` };
  }
  const tarballUrl = assertSameRegistryOriginUrl(
    tarballRaw,
    DEFAULT_NPM_REGISTRY_ORIGIN,
    `tarball for ${id}`,
  );
  let archiveResponse: Response;
  try {
    archiveResponse = await fetchImpl(tarballUrl.href, {
      method: 'HEAD',
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(30_000),
    });
    if (archiveResponse.status === 405) {
      // tolerates: draining 405 response before retrying with GET.
      await archiveResponse.body?.cancel().catch(() => {});
      archiveResponse = await fetchImpl(tarballUrl.href, {
        method: 'GET',
        redirect: 'error',
        headers: { 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(30_000),
      });
    }
  } catch (cause) {
    return {
      served: false,
      reason: `${id} dist.tarball probe failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  // tolerates: draining tarball probe body after inspecting HTTP status.
  await archiveResponse.body?.cancel().catch(() => {});
  if (archiveResponse.ok) return { served: true };
  return {
    served: false,
    reason: `${id} metadata exists but dist.tarball returned HTTP ${archiveResponse.status}`,
  };
}

/**
 * When the publishing workflow fails after npm already accepted the version (for example because
 * CDN tarball replication outlasted the workflow's visibility window), wait for every accepted
 * archive to return HTTP 200 before failing the stage.
 */
export async function waitForAcceptedRegistryArchives(input: {
  packages: readonly ResolvedLibraryPackage[];
  fetchImpl: NpmRegistryFetch;
  sleep: (milliseconds: number) => Promise<void>;
  now: () => number;
  timeoutMs: number;
  pollIntervalMs: number;
  workflowError: unknown;
  project?: string;
  cwd?: string;
  progressRoot?: string;
  environment?: Readonly<Record<string, string | undefined>>;
}): Promise<void> {
  const startedAt = input.now();
  let attempts = 0;
  let lastReason = 'archive visibility check did not start';
  const list = namedLibraryPackages(input.packages);
  const stepNameOf = (item: ResolvedLibraryPackage) =>
    `npm archive ${item.name}@${item.version}`;
  const servedPackages = new Set<string>();
  const canOpenWait =
    input.progressRoot !== undefined || !refusesRealNodeRoot(input.environment);
  const waitSession: RunProgressSession | null =
    canOpenWait && input.packages.length > 0
      ? await openRunProgress({
          kind: 'wait',
          label: `npm · archive visibility (${list})`.slice(0, 200),
          project: input.project ?? null,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          deadlineAt: new Date(startedAt + input.timeoutMs),
          steps: input.packages.map((item) => ({ name: stepNameOf(item), wave: 1 })),
          ...(input.progressRoot === undefined
            ? {}
            : { progressRoot: input.progressRoot }),
          ...(input.environment === undefined ? {} : { environment: input.environment }),
          now: () => new Date(input.now()),
        })
      : null;
  let waitOutcome: 'passed' | 'failed' | 'expired' = 'failed';
  let activePackageStep: string | null = null;
  if (waitSession !== null && input.packages[0] !== undefined) {
    activePackageStep = stepNameOf(input.packages[0]);
    await waitSession.startStep(activePackageStep);
  }

  try {
    for (;;) {
      const elapsed = Math.max(0, input.now() - startedAt);
      if (elapsed >= input.timeoutMs) {
        waitOutcome = 'expired';
        throw new NpmPublicationError(
          'visibility-timeout',
          `npm accepted ${list}, but its archive was not served within ${input.timeoutMs} ms (${lastReason}); re-run the release once the archive is served (elapsed ${elapsed} ms, ${attempts} attempt(s))`,
          {
            cause: input.workflowError,
            details: {
              timeoutMs: input.timeoutMs,
              elapsedMs: elapsed,
              attempts,
              acceptedByRegistry: true,
              lastReason,
            },
          },
        );
      }
      attempts += 1;
      let pending: string | null = null;
      for (const item of input.packages) {
        const key = `${item.name}@${item.version}`;
        if (servedPackages.has(key)) continue;
        const step = stepNameOf(item);
        if (waitSession !== null && activePackageStep !== step) {
          activePackageStep = step;
          await waitSession.startStep(step);
        }
        const probe = await probeRegistryArchiveServed(item, input.fetchImpl);
        if (!probe.served) {
          pending = probe.reason;
          break;
        }
        servedPackages.add(key);
        await waitSession?.finishStep(step, 'passed');
      }
      if (pending === null) {
        waitOutcome = 'passed';
        return;
      }
      lastReason = pending;
      const afterElapsed = Math.max(0, input.now() - startedAt);
      const remaining = input.timeoutMs - afterElapsed;
      if (remaining <= 0) {
        waitOutcome = 'expired';
        throw new NpmPublicationError(
          'visibility-timeout',
          `npm accepted ${list}, but its archive was not served within ${input.timeoutMs} ms (${lastReason}); re-run the release once the archive is served (elapsed ${afterElapsed} ms, ${attempts} attempt(s))`,
          {
            cause: input.workflowError,
            details: {
              timeoutMs: input.timeoutMs,
              elapsedMs: afterElapsed,
              attempts,
              acceptedByRegistry: true,
              lastReason,
            },
          },
        );
      }
      await input.sleep(Math.min(input.pollIntervalMs, remaining));
    }
  } finally {
    if (waitSession !== null) {
      await waitSession.finish(
        waitOutcome,
        waitOutcome === 'failed' ? activePackageStep : null,
      );
    }
  }
}
