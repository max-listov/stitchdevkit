#!/usr/bin/env bun
import { parseCliArgs } from 'stitchkit/cli';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { NodeOwnerSourceApprovalSchema } from './owner-source-identity.ts';
import { updateNodeFromOwnerSource } from './owner-source-update.ts';
import { nodeSurfaceConverged } from './surface-update.ts';

const Text = z.string().min(1);
const NodeOwnerSourceUpdateInputSchema = z.strictObject({
  'source-root': Text,
  'origin-root': Text,
  'trust-key': Text,
  approval: Text,
  'target-root': Text.optional(),
  'home-directory': Text.optional(),
  runtime: Text.optional(),
  'no-update': z.boolean().optional(),
});

/** What the command prints when its arguments cannot be accepted, ahead of the reason. */
export const NODE_OWNER_SOURCE_UPDATE_USAGE =
  'Usage: node-owner-source-update --source-root <dir> --origin-root <dir> --trust-key <pem> --approval <file> [--target-root <dir>] [--home-directory <dir>] [--runtime <bun>] [--no-update]';

function readInput(args: string[]) {
  const parsed = parseCliArgs(args, NodeOwnerSourceUpdateInputSchema, {
    positionals: [],
  });
  const { options } = parsed;
  if (
    options.json ||
    options.dryRun ||
    options.help ||
    options.quiet ||
    options.wait ||
    options.waitTimeout !== undefined ||
    options.outputDir !== undefined ||
    options.view !== undefined
  )
    throw new Error('The owner-source update has no presentation options');
  return NodeOwnerSourceUpdateInputSchema.parse(parsed.toolArgs);
}

export async function runNodeOwnerSourceUpdate(args: string[]): Promise<number> {
  let input: ReturnType<typeof readInput>;
  try {
    input = readInput(args);
  } catch (cause) {
    throw new Error(NODE_OWNER_SOURCE_UPDATE_USAGE, { cause });
  }
  const approval = NodeOwnerSourceApprovalSchema.parse(
    JSON.parse(String(await readBoundedRegularFile(input.approval, 16_384))),
  );
  const answer = await updateNodeFromOwnerSource({
    sourceRoot: input['source-root'],
    originRoot: input['origin-root'],
    trustKey: input['trust-key'],
    approval,
    skipUpdate: input['no-update'] ?? false,
    ...(input['target-root'] ? { targetRoot: input['target-root'] } : {}),
    ...(input['home-directory'] ? { homeDirectory: input['home-directory'] } : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
  });
  console.log(JSON.stringify(answer));
  return answer.surface && !nodeSurfaceConverged(answer.surface) ? 1 : 0;
}

if (import.meta.main) process.exit(await runNodeOwnerSourceUpdate(Bun.argv.slice(2)));
