#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runTerminalCommand } from 'stitchdevkit';
import { z } from 'zod';
import { RELEASE_VERSION_PATTERN } from '../packages/sdk/src/release-version.ts';
import {
  type CandidateGit,
  checkoutGit,
  resolveReleaseCandidate,
} from './release-candidate.ts';
import {
  type ReleaseCommandOutcome,
  releaseStages,
  runReleaseStages,
} from './release-command.ts';
import { releaseCommandEnvironment } from './release-transaction/lifetime.ts';
import {
  ReleaseWorkItemsNoteSchema,
  WORK_ITEMS_NOTES_REF,
} from './release-transaction/publication-intent.ts';

const PackageSchema = z.object({ version: z.string() });

const USAGE =
  'Usage: bun run release <version> [--gates-only [--message <file> --work-items <file>]]';

/**
 * What must hold before the first stage runs: the version asked for is the one the tree
 * claims. Which commit is released — HEAD, or the candidate gated from the uncommitted
 * tree — is `resolveReleaseCandidate`'s answer, so a dirty tree never publishes something
 * other than what the operator is looking at.
 */
export async function releasePreflightRefusal(input: {
  version: string;
  root: string;
}): Promise<string | null> {
  if (!RELEASE_VERSION_PATTERN.test(input.version)) return USAGE;
  const claimed = PackageSchema.parse(
    JSON.parse(await readFile(path.join(input.root, 'package.json'), 'utf8')),
  ).version;
  if (claimed !== input.version) {
    return `release-version-mismatch: asked for ${input.version}, the tree claims ${claimed}`;
  }
  return null;
}

/**
 * `<version>`, `<version> --gates-only` or `<version> --gates-only --message <file> --work-items
 * <file>`; null for anything else. A message comes with its work items: a release that names what
 * it is for also names the tasks it carries, `[]` when it carries none, so forgetting them is a
 * refusal at the command line rather than a version every reader sees as `not-provided`.
 */
export function parseReleaseArguments(argv: readonly string[]): {
  version: string;
  gatesOnly: boolean;
  messageFile?: string;
  workItemsFile?: string;
} | null {
  const [version, flag, messageFlag, messageFile, itemsFlag, itemsFile, ...rest] = argv;
  if (version === undefined || rest.length > 0) return null;
  if (flag === undefined) return { version, gatesOnly: false };
  if (flag !== '--gates-only') return null;
  if (messageFlag === undefined) return { version, gatesOnly: true };
  if (messageFlag !== '--message' || messageFile === undefined) return null;
  if (itemsFlag !== '--work-items' || itemsFile === undefined) return null;
  return { version, gatesOnly: true, messageFile, workItemsFile: itemsFile };
}

/**
 * Note the work items on the candidate, so both seals of the release declare them. The file is
 * read and validated before anything is written; a wrong list refuses the release by name.
 */
export async function noteReleaseWorkItems(
  git: CandidateGit,
  candidateSha: string,
  workItemsFile: string,
): Promise<string | null> {
  const parsed = ReleaseWorkItemsNoteSchema.safeParse(
    JSON.parse(await readFile(workItemsFile, 'utf8')),
  );
  if (!parsed.success)
    return `release-work-items-invalid: ${workItemsFile}: ${parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
      .join('; ')}`;
  await git([
    'notes',
    `--ref=${WORK_ITEMS_NOTES_REF}`,
    'add',
    '--force',
    '--message',
    JSON.stringify(parsed.data),
    candidateSha,
  ]);
  return null;
}

export async function runRelease(input: {
  version: string;
  gatesOnly?: boolean;
  messageFile?: string;
  workItemsFile?: string;
  root: string;
  git?: CandidateGit;
  run: (command: readonly string[]) => Promise<number>;
}): Promise<ReleaseCommandOutcome | { refusal: string }> {
  const refusal = await releasePreflightRefusal({
    version: input.version,
    root: input.root,
  });
  if (refusal) return { refusal };
  const git = input.git ?? checkoutGit(input.root);
  const candidate = await resolveReleaseCandidate(git, {
    gatesOnly: input.gatesOnly === true,
    ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
  });
  if ('refusal' in candidate) return candidate;
  if (input.workItemsFile !== undefined) {
    const itemsRefusal = await noteReleaseWorkItems(
      git,
      candidate.candidateSha,
      input.workItemsFile,
    );
    if (itemsRefusal) return { refusal: itemsRefusal };
  }
  return await runReleaseStages(
    releaseStages({
      version: input.version,
      candidateSha: candidate.candidateSha,
      branch: await git(['rev-parse', '--abbrev-ref', 'HEAD']),
      ...(input.gatesOnly ? { gatesOnly: true } : {}),
      ...(candidate.adopt ? { adopt: true } : {}),
    }),
    input.run,
    Date.now,
    input.gatesOnly ? 'gated' : 'released',
  );
}

if (import.meta.main) {
  const environment = await releaseCommandEnvironment();
  const parsed = parseReleaseArguments(Bun.argv.slice(2));
  const version = parsed?.version ?? '';
  const outcome = await runRelease({
    version,
    ...(parsed?.gatesOnly ? { gatesOnly: true } : {}),
    ...(parsed?.messageFile === undefined ? {} : { messageFile: parsed.messageFile }),
    ...(parsed?.workItemsFile === undefined
      ? {}
      : { workItemsFile: parsed.workItemsFile }),
    root: process.cwd(),
    run: async (command) => {
      console.log(`\n━━ ${command.join(' ')}`);
      const [executable, ...args] = command;
      if (!executable) throw new Error('A release stage names an executable');
      return await runTerminalCommand({
        argv: [executable, ...args],
        environment,
        /* Give `release:publish` room to stop its gate scope and record a terminal publication event. */
        stop: { target: 'leader', signal: 'SIGTERM', graceMs: 60_000 },
      });
    },
  });
  if ('refusal' in outcome) {
    console.error(outcome.refusal);
    process.exit(2);
  }
  console.log(JSON.stringify(outcome, null, 2));
  if (outcome.failedStage) {
    console.error(
      `release stopped at ${outcome.failedStage}. Every stage is idempotent: fix the cause and run \`bun run release ${version}\` again.`,
    );
  }
  process.exit(outcome.status === 'failed' ? 1 : 0);
}
