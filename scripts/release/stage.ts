#!/usr/bin/env bun
import {
  checkoutCommands,
  type ReleaseContext,
  runLibraryStage,
} from 'stitchdevkit/release/library';
import { z } from 'zod';
import { DEVKIT_LIBRARY } from './devkit.ts';

/**
 * One stage of `bun run release`, as the command the release prints before it runs it: a stage
 * that stopped is repeated by hand with exactly that line.
 */
export const ReleaseStageNameSchema = z.enum([
  'candidate',
  'ci',
  'gates',
  'evidence',
  'commit',
  'tag',
  'push',
  'assemble',
  'github-release',
  'npm',
  'verify',
  'publish-release',
  'node-update',
]);
export const RELEASE_STAGE_NAMES = ReleaseStageNameSchema.options;
export type ReleaseStageName = z.infer<typeof ReleaseStageNameSchema>;

const CANDIDATE_PINNED_STAGES = new Set<ReleaseStageName>([
  'candidate',
  'ci',
  'evidence',
  'commit',
  'tag',
  'push',
]);
const CANDIDATE_SHA_PATTERN = /^[0-9a-f]{40}$/;

const USAGE = `Usage: bun scripts/release/stage.ts <${RELEASE_STAGE_NAMES.join('|')}> <version> [--message <file>] [--candidate <sha>]`;

export function parseReleaseStageArguments(argv: readonly string[]): {
  stage: ReleaseStageName;
  version: string;
  messageFile?: string;
  candidateSha?: string;
} | null {
  const [stage, version, ...flags] = argv;
  if (stage === undefined || version === undefined || flags.length % 2 !== 0) return null;
  const known = RELEASE_STAGE_NAMES.find((name) => name === stage);
  if (known === undefined) return null;
  const parsed: {
    stage: ReleaseStageName;
    version: string;
    messageFile?: string;
    candidateSha?: string;
  } = { stage: known, version };
  for (let index = 0; index < flags.length; index += 2) {
    const [flag, value] = [flags[index], flags[index + 1]];
    if (value === undefined || value.startsWith('--')) return null;
    if (flag === '--message') {
      if (known !== 'candidate' || parsed.messageFile !== undefined) return null;
      parsed.messageFile = value;
    } else if (flag === '--candidate') {
      if (
        !CANDIDATE_PINNED_STAGES.has(known) ||
        parsed.candidateSha !== undefined ||
        !CANDIDATE_SHA_PATTERN.test(value)
      )
        return null;
      parsed.candidateSha = value;
    } else {
      return null;
    }
  }
  return parsed;
}

/** One stage of DevKit's release, run by the publication primitive from DevKit's declaration. */
export async function runReleaseStage(
  context: ReleaseContext,
  stage: ReleaseStageName,
  messageFile: string | undefined,
  candidateSha?: string,
): Promise<void> {
  await runLibraryStage(DEVKIT_LIBRARY, context, stage, {
    ...(messageFile === undefined ? {} : { messageFile }),
    ...(candidateSha === undefined ? {} : { candidateSha }),
  });
}

if (import.meta.main) {
  const parsed = parseReleaseStageArguments(Bun.argv.slice(2));
  if (parsed === null) {
    console.error(USAGE);
    process.exit(2);
  }
  const root = process.cwd();
  try {
    await runReleaseStage(
      {
        root,
        version: parsed.version,
        tag: `v${parsed.version}`,
        commands: checkoutCommands(root),
        say: (line) => console.log(line),
      },
      parsed.stage,
      parsed.messageFile,
      parsed.candidateSha,
    );
  } catch (error) {
    console.error(
      `✗ ${parsed.stage}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
