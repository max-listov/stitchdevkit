#!/usr/bin/env bun
import { z } from 'zod';
import workspace from '../package.json';
import sdk from '../packages/sdk/package.json';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';

/**
 * Whether the shared Biome presets are proved on the Biome a project installs today.
 *
 * Projects own Biome and take its patches as they come; the presets are data that their Biome
 * reads. The package therefore develops and tests on the registry's latest Biome and accepts
 * every patch of that minor through its peer range. A newer patch is a pin to move — the presets
 * are proved on the release a project is about to install, not on last week's. A newer minor is
 * outside the range on purpose: a minor once renamed keys the presets used and broke every
 * consumer's check before it read a file, so the presets move to it deliberately, never by a bump.
 *
 * `bun scripts/biome-latest.ts [version]` — with no version, the registry's `latest`.
 */
const LatestSchema = z.object({ version: ReleaseVersionSchema });

export interface BiomeLatestInput {
  /** The exact Biome the workspace develops and tests with. */
  pinned: string;
  /** The range the package declares to projects. */
  peer: string;
  /** The registry's `latest`. */
  latest: string;
}

export function biomeLatestVerdict(input: BiomeLatestInput): {
  ok: boolean;
  line: string;
} {
  const { pinned, peer, latest } = input;
  if (!Bun.semver.satisfies(pinned, peer))
    return {
      ok: false,
      line: `biome-pin-outside-peer: the workspace tests on Biome ${pinned}, which the declared peer ${peer} does not accept`,
    };
  const order = Bun.semver.order(latest, pinned);
  if (order === 0)
    return {
      ok: true,
      line: `✓ Biome ${pinned} is the registry's latest; the presets are proved on it and accept ${peer}`,
    };
  if (order < 0)
    return {
      ok: false,
      line: `biome-ahead-of-latest: the workspace tests on Biome ${pinned}, newer than the registry's latest ${latest}; pin the release projects install`,
    };
  if (Bun.semver.satisfies(latest, peer))
    return {
      ok: false,
      line: `biome-behind-latest: the registry's latest Biome is ${latest}, the presets are proved on ${pinned}. Run \`bun add -d -E @biomejs/biome@${latest}\`, move the root biome.json schema to ${latest}, and run the gates again`,
    };
  return {
    ok: false,
    line: `biome-minor-outside-presets: the registry's latest Biome is ${latest}, outside the declared peer ${peer}. Move the presets deliberately: pin ${latest}, adapt the keys it renamed or removed, then widen the peer to its minor`,
  };
}

async function latestBiome(): Promise<string> {
  const response = await fetch('https://registry.npmjs.org/@biomejs%2Fbiome/latest', {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`the registry answered ${response.status}`);
  return LatestSchema.parse(await response.json()).version;
}

/** An unanswered question is not a green: the stage stops with the reason it could not ask. */
function unreadable(error: unknown): never {
  console.error(
    `biome-latest-unreadable: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}

if (import.meta.main) {
  const latest = Bun.argv[2] ?? (await latestBiome().catch(unreadable));
  const verdict = biomeLatestVerdict({
    pinned: workspace.devDependencies['@biomejs/biome'],
    peer: sdk.peerDependencies['@biomejs/biome'],
    latest,
  });
  if (!verdict.ok) {
    console.error(verdict.line);
    process.exit(1);
  }
  console.log(verdict.line);
}
