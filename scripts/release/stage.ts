#!/usr/bin/env bun
import { z } from 'zod';
import { PUBLIC_RELEASE_REPOSITORY } from '../publication-guard.ts';
import { releaseDisciplineRefusal } from '../release-discipline.ts';
import { checkoutCommands, type ReleaseContext } from './commands.ts';
import {
  assembleStage,
  githubReleaseStage,
  nodeUpdateStage,
  npmStage,
  publishReleaseStage,
  verifyStage,
} from './publication-stages.ts';
import {
  candidateStage,
  ciStage,
  commitStage,
  evidenceStage,
  gatesStage,
  pushStage,
  tagStage,
} from './tree-stages.ts';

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

const USAGE = `Usage: bun scripts/release/stage.ts <${RELEASE_STAGE_NAMES.join('|')}> <version> [--message <file>]`;

export function parseReleaseStageArguments(argv: readonly string[]): {
  stage: ReleaseStageName;
  version: string;
  messageFile?: string;
} | null {
  const [stage, version, flag, messageFile, ...rest] = argv;
  if (stage === undefined || version === undefined || rest.length > 0) return null;
  const known = RELEASE_STAGE_NAMES.find((name) => name === stage);
  if (known === undefined) return null;
  if (flag === undefined) return { stage: known, version };
  if (flag !== '--message' || messageFile === undefined || known !== 'candidate')
    return null;
  return { stage: known, version, messageFile };
}

export async function runReleaseStage(
  context: ReleaseContext,
  stage: ReleaseStageName,
  messageFile: string | undefined,
): Promise<void> {
  const { root, version } = context;
  const repository = PUBLIC_RELEASE_REPOSITORY;
  if (stage === 'candidate') return await candidateStage(context, { messageFile });
  if (stage === 'ci') return await ciStage(context, { repository });
  if (stage === 'gates') return await gatesStage(context);
  if (stage === 'evidence') return await evidenceStage(context, { repository });
  if (stage === 'commit') return await commitStage(context);
  if (stage === 'tag')
    return await tagStage(context, {
      repository,
      message: `StitchDevKit ${version}`,
      refusal: () => releaseDisciplineRefusal(root, version),
    });
  if (stage === 'push') return await pushStage(context);
  if (stage === 'assemble') return await assembleStage(context, { repository });
  if (stage === 'github-release')
    return await githubReleaseStage(context, { repository });
  if (stage === 'npm') return await npmStage(context, { repository });
  if (stage === 'verify') return await verifyStage(context, { repository });
  if (stage === 'publish-release')
    return await publishReleaseStage(context, { repository });
  return await nodeUpdateStage(context);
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
    );
  } catch (error) {
    console.error(
      `✗ ${parsed.stage}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
