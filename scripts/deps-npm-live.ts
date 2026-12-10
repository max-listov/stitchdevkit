#!/usr/bin/env bun
import { describeFailure } from '../packages/sdk/release/src/terminal/failure-text.ts';
import { DEFAULT_NPM_REGISTRY } from '../packages/sdk/src/deps/registry-config.ts';
import {
  fetchNpmRegistryMetadata,
  type RegistryMetadataFetcher,
} from '../packages/sdk/src/deps/stable-registry.ts';

/**
 * Whether the public npm registry still answers the way `devkit-deps` reads it, asked of the
 * registry itself: the one-version document `/<name>/latest` for an unscoped and for a scoped name,
 * through the product's own reader. A package whose whole document is tens of megabytes is read
 * through that endpoint, so a registry that stopped answering it would turn every lookup of such a
 * package into a refusal.
 *
 * It is not a gate stage: the gates assert nothing about the contents or the reachability of a
 * registry the project does not run (the gate's tests use a loopback registry with known contents).
 * It is run by hand or on a schedule: `bun run deps:npm-live [registry-url]`. A registry it cannot
 * reach is named as such (`npm-registry-unreachable`), and one that answers with an error status
 * as `npm-registry-refused`; neither is read as a broken assumption.
 */

/** Packages whose `latest` is a stable release: one without a scope and one with. */
export const LIVE_PROBES: readonly string[] = ['zod', '@prisma/client'];

export interface LiveVerdict {
  readonly ok: boolean;
  readonly lines: readonly string[];
}

/** Ask `registryUrl` for the latest release of each probe, as `devkit-deps` asks. */
export async function npmRegistryLiveVerdict(input: {
  registryUrl?: string;
  probes?: readonly string[];
  fetchMetadata?: RegistryMetadataFetcher;
}): Promise<LiveVerdict> {
  const registryUrl = input.registryUrl ?? DEFAULT_NPM_REGISTRY;
  const host = new URL(registryUrl).host;
  const fetchMetadata = input.fetchMetadata ?? fetchNpmRegistryMetadata;
  const lines: string[] = [];
  let ok = true;
  for (const name of input.probes ?? LIVE_PROBES) {
    let metadata: Awaited<ReturnType<RegistryMetadataFetcher>>;
    try {
      metadata = await fetchMetadata(name, { registryUrl });
    } catch (error) {
      return {
        ok: false,
        lines: [
          ...lines,
          `${error instanceof Error && error.cause !== undefined ? 'npm-registry-unreachable' : 'npm-registry-refused'}: ${host}: ${name}: ${describeFailure(error)}`,
        ],
      };
    }
    const latest = metadata['dist-tags']?.latest;
    if (metadata.complete !== false || latest === undefined) {
      ok = false;
      lines.push(
        `npm-registry-latest-unanswered: ${host} did not answer ${name}/latest with a stable release; devkit-deps read the whole document instead`,
      );
      continue;
    }
    lines.push(`✓ ${host} answers ${name}/latest: ${latest}`);
  }
  return { ok, lines };
}

if (import.meta.main) {
  const verdict = await npmRegistryLiveVerdict({ registryUrl: Bun.argv[2] });
  for (const line of verdict.lines) (verdict.ok ? console.log : console.error)(line);
  process.exit(verdict.ok ? 0 : 1);
}
