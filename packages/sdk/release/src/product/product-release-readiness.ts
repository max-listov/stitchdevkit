import type { ProductRelease } from './product-release-contract.ts';
import {
  assertProductReleaseTag,
  inspectProductRelease,
  readProductReleaseCandidate,
  readProductReleaseSource,
} from './product-release-preflight.ts';
import { readProductReleaseRegistry } from './product-release-registry.ts';

type ReadinessCheck = {
  check:
    | 'committed-source'
    | 'runtime-manifest'
    | 'registry'
    | 'candidate'
    | 'tag'
    | 'publication';
  status: 'ready' | 'unknown' | 'refused';
  reason?: string;
};
interface ProductReleaseReadiness {
  status: 'ready' | 'unknown' | 'refused';
  checks: ReadinessCheck[];
  release?: ProductRelease;
  disposition?: 'ready' | 'retry' | 'unchanged';
}

/** Collect independent adoption prerequisites; this never provisions or changes source. */
export async function inspectProductReleaseReadiness(
  input: Parameters<typeof readProductReleaseCandidate>[0] & {
    registryFile: string;
    committedSource: boolean;
    runtimeManifestAvailable: boolean;
  },
): Promise<ProductReleaseReadiness> {
  const checks: ReadinessCheck[] = [
    {
      check: 'committed-source',
      status: input.committedSource ? 'ready' : 'refused',
      ...(!input.committedSource
        ? { reason: 'product-release-requires-committed-source' }
        : {}),
    },
    {
      check: 'runtime-manifest',
      status:
        input.unit.kind !== 'application' || input.runtimeManifestAvailable
          ? 'ready'
          : 'refused',
      ...(input.unit.kind === 'application' && !input.runtimeManifestAvailable
        ? { reason: 'product-application-requires-runtime-manifest' }
        : {}),
    },
  ];
  const reason = (error: unknown) =>
    error instanceof Error ? error.message : String(error);
  const [registry, candidate, tag] = await Promise.all([
    readProductReleaseRegistry(input.registryFile),
    readProductReleaseCandidate(input).then(
      (release) =>
        ({ status: 'ready', release }) satisfies {
          status: 'ready';
          release: ProductRelease;
        },
      (error: unknown) =>
        ({ status: 'refused', reason: reason(error) }) satisfies {
          status: 'refused';
          reason: string;
        },
    ),
    (async (): Promise<ReadinessCheck> => {
      try {
        const source = await readProductReleaseSource(input);
        // The tag check needs only identity and tag, not a registry or valid notes.
        await assertProductReleaseTag(input.repositoryRoot, {
          tag: source.tag,
          identity: { sha: input.sha },
        });
        return { check: 'tag', status: 'ready' };
      } catch (error) {
        return { check: 'tag', status: 'refused', reason: reason(error) };
      }
    })(),
  ]);
  checks.push(
    registry.status === 'ok'
      ? { check: 'registry', status: 'ready' }
      : { check: 'registry', status: 'unknown', reason: registry.reason },
  );
  checks.push(
    candidate.status === 'ready'
      ? { check: 'candidate', status: 'ready' }
      : { check: 'candidate', status: 'refused', reason: candidate.reason },
  );
  checks.push(tag);
  let disposition: ProductReleaseReadiness['disposition'];
  if (registry.status === 'ok' && candidate.status === 'ready') {
    const inspected = await inspectProductRelease(input);
    if ('reason' in inspected)
      checks.push({
        check: 'publication',
        status: inspected.status,
        reason: inspected.reason,
      });
    else disposition = inspected.status;
  }
  return {
    status: checks.some((check) => check.status === 'refused')
      ? 'refused'
      : checks.some((check) => check.status === 'unknown')
        ? 'unknown'
        : 'ready',
    checks,
    ...(candidate.status === 'ready' ? { release: candidate.release } : {}),
    ...(disposition ? { disposition } : {}),
  };
}
