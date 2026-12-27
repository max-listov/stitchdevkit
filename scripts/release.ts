#!/usr/bin/env bun
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ReleaseWorkItemReferenceSchema,
  sealReleaseIntentDeclaration,
} from 'stitchdevkit/release';
import type { ReleaseIntentDeclaration } from 'stitchdevkit/release/contracts';
import {
  checkoutCommands,
  type LibraryReleaseStage,
  libraryReleaseStages,
  type ReleaseGit,
  runLibraryRelease,
} from 'stitchdevkit/release/library';
import type {
  ConductedOutcome,
  PublicationConductorJournal,
} from 'stitchdevkit/release/publication';
import { z } from 'zod';
import { ambientEnvironmentWithoutInspector } from '../packages/sdk/src/command.ts';
import { isMissing } from '../packages/sdk/src/fs-presence.ts';
import { RELEASE_VERSION_PATTERN } from '../packages/sdk/src/release-version.ts';
import { runTerminalCommand } from '../packages/sdk/src/terminal-command.ts';
import { treePackages } from './gate-tree-packages.ts';
import { DEVKIT_LIBRARY } from './release/devkit.ts';
import {
  type NodeHoldStatus,
  nodeUpdatePlan,
  readNodeHold,
} from './release/node-hold.ts';
import { requireReleasePublisherProfile } from './release/publisher.ts';
import { stitchKitNotice } from './release/stitchkit-latest.ts';

const PackageSchema = z.object({ version: z.string() });

const USAGE =
  'Usage: bun run release <version> [--message <file>] [--work-items <file>] [--actor <spec>]';

/**
 * One DevKit release as one command, over the steps an operator used to run by hand.
 *
 * A release is a candidate commit proved twice at once (the node's full gate and a clean runner),
 * committed, tagged and pushed; its signed assets as a draft GitHub Release; the same signed
 * archive published to npm; both checked from the outside; the release made public; and this
 * node updated to it. Every stage passes over what an earlier run already did, so a release that
 * stopped is run again from the top. Each transition is written to the node's publication
 * journal, which is where the shared release page reads it. The stages are those of the
 * publication primitive, run from DevKit's declaration (`./release/devkit.ts`).
 */
export function releaseStages(input: {
  version: string;
  /** The message of the release commit, when the tree is not committed yet. */
  messageFile?: string;
}): LibraryReleaseStage[] {
  return libraryReleaseStages(DEVKIT_LIBRARY, input);
}

/**
 * What stops a release before any stage runs: a version that is not one, a tree that claims
 * another, a machine that does not publish DevKit, a message file that is not there.
 */
export async function releasePreflightRefusal(input: {
  version: string;
  root: string;
  messageFile?: string;
  publisher?: () => Promise<unknown>;
}): Promise<string | null> {
  if (!RELEASE_VERSION_PATTERN.test(input.version)) return USAGE;
  const claimed = PackageSchema.parse(
    JSON.parse(await readFile(path.join(input.root, 'package.json'), 'utf8')),
  ).version;
  if (claimed !== input.version) {
    return `release-version-mismatch: asked for ${input.version}, the tree claims ${claimed}`;
  }
  const [fromTree] = await treePackages(input.root);
  if (fromTree)
    return `release-package-not-published: ${fromTree.name} ${fromTree.version} comes from ${fromTree.archivePath}; publish it, pin the published version and remove it from overrides`;
  try {
    await (input.publisher ?? requireReleasePublisherProfile)();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (input.messageFile !== undefined) {
    try {
      await readFile(input.messageFile, 'utf8');
    } catch (error) {
      if (!isMissing(error)) throw error;
      return `release-message-missing: ${input.messageFile} does not exist`;
    }
  }
  return null;
}

/**
 * The work items a release resolves, as the publication journal carries them.
 *
 * A consumer that waits for a DevKit task declares `requires: work-item`, and the resolver reads the
 * publication's release intent: without it, the wait was lifted only by a letter. The list is made
 * in the private backlog and handed in as a file, because the public source does not read it.
 */
export async function releaseIntentOf(input: {
  workItemsFile: string;
  messageFile?: string;
  now?: () => Date;
}): Promise<ReleaseIntentDeclaration> {
  let raw: string;
  try {
    raw = await readFile(input.workItemsFile, 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
    throw new Error(`release-work-items-missing: ${input.workItemsFile} does not exist`);
  }
  const items = z
    .array(ReleaseWorkItemReferenceSchema)
    .min(1)
    .max(64)
    .safeParse(JSON.parse(raw));
  if (!items.success)
    throw new Error(
      `release-work-items-invalid: ${input.workItemsFile}: ${items.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  const purpose =
    input.messageFile === undefined
      ? ''
      : (await readFile(input.messageFile, 'utf8')).trim().slice(0, 4_096);
  return sealReleaseIntentDeclaration({
    schemaVersion: 2,
    purpose: purpose ? { status: 'declared', text: purpose } : { status: 'not-provided' },
    workItems: { status: 'declared', items: items.data },
    provenance: {
      kind: 'human-authored',
      declaredAt: (input.now ?? (() => new Date()))().toISOString(),
    },
    workItemTransitions: { status: 'unknown', reason: 'not-declared' },
  });
}

/**
 * The line a release says before its first stage when this node will not simply take the
 * version: a working-tree build to be restored, or a hold `node-update` will stop on. The node is
 * not the publication, so this never refuses the release; it makes the outcome of `node-update`
 * known before GitHub and npm are touched rather than after.
 */
export async function nodeHoldNotice(input: {
  version: string;
  read: () => Promise<NodeHoldStatus | null>;
}): Promise<string | null> {
  let hold: NodeHoldStatus | null;
  try {
    hold = await input.read();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (hold === null) return null;
  const plan = nodeUpdatePlan(hold, input.version);
  return plan.action === 'update' ? null : plan.line;
}

/** `<version>`, optionally followed by `--message <file>`, `--work-items <file>`, `--actor <spec>`. */
export function parseReleaseArguments(argv: readonly string[]): {
  version: string;
  messageFile?: string;
  workItemsFile?: string;
  actor?: string;
} | null {
  const [version, ...flags] = argv;
  if (version === undefined || flags.length % 2 !== 0) return null;
  const parsed: {
    version: string;
    messageFile?: string;
    workItemsFile?: string;
    actor?: string;
  } = {
    version,
  };
  for (let index = 0; index < flags.length; index += 2) {
    const [flag, value] = [flags[index], flags[index + 1]];
    if (value === undefined || value.startsWith('--')) return null;
    if (flag === '--message' && parsed.messageFile === undefined)
      parsed.messageFile = path.resolve(value);
    else if (flag === '--work-items' && parsed.workItemsFile === undefined)
      parsed.workItemsFile = path.resolve(value);
    else if (flag === '--actor' && parsed.actor === undefined) parsed.actor = value;
    else return null;
  }
  return parsed;
}

export async function runRelease(input: {
  version: string;
  messageFile?: string;
  workItemsFile?: string;
  actor?: string;
  root: string;
  publisher?: () => Promise<unknown>;
  /** This node's hold against `devkit update`; the installed `devkit status` by default. */
  nodeHold?: () => Promise<NodeHoldStatus | null>;
  git?: ReleaseGit;
  journal?: PublicationConductorJournal;
  run: (
    command: readonly string[],
    environment: Readonly<Record<string, string>>,
  ) => Promise<number>;
  report?: (line: string) => void;
}): Promise<ConductedOutcome | { refusal: string }> {
  const refusal = await releasePreflightRefusal({
    version: input.version,
    root: input.root,
    ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
    ...(input.publisher === undefined ? {} : { publisher: input.publisher }),
  });
  if (refusal) return { refusal };
  const notice = await nodeHoldNotice({
    version: input.version,
    read: input.nodeHold ?? (() => readNodeHold(checkoutCommands(input.root))),
  });
  if (notice !== null)
    (input.report ?? ((line: string) => console.log(`→ release: ${line}`)))(notice);
  let releaseIntent: ReleaseIntentDeclaration | undefined;
  if (input.workItemsFile !== undefined) {
    try {
      releaseIntent = await releaseIntentOf({
        workItemsFile: input.workItemsFile,
        ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
      });
    } catch (error) {
      return { refusal: error instanceof Error ? error.message : String(error) };
    }
  }
  return await runLibraryRelease(DEVKIT_LIBRARY, {
    root: input.root,
    version: input.version,
    run: input.run,
    ...(input.messageFile === undefined ? {} : { messageFile: input.messageFile }),
    ...(releaseIntent === undefined ? {} : { releaseIntent }),
    ...(input.actor === undefined ? {} : { actor: input.actor }),
    ...(input.git === undefined ? {} : { git: input.git }),
    ...(input.journal === undefined ? {} : { journal: input.journal }),
    ...(input.report === undefined ? {} : { report: input.report }),
  });
}

if (import.meta.main) {
  const parsed = parseReleaseArguments(Bun.argv.slice(2));
  if (parsed === null) {
    console.error(USAGE);
    process.exit(2);
  }
  const { version } = parsed;
  const stitchKit = await stitchKitNotice();
  if (stitchKit !== null) console.log(`→ release: ${stitchKit}`);
  const outcome = await runRelease({
    version,
    ...(parsed.messageFile === undefined ? {} : { messageFile: parsed.messageFile }),
    ...(parsed.workItemsFile === undefined
      ? {}
      : { workItemsFile: parsed.workItemsFile }),
    ...(parsed.actor === undefined ? {} : { actor: parsed.actor }),
    root: process.cwd(),
    run: async (command, environment) => {
      console.log(`\n━━ ${command.join(' ')}`);
      const [executable, ...args] = command;
      if (!executable) throw new Error('A release stage names an executable');
      return await runTerminalCommand({
        argv: [executable, ...args],
        environment: ambientEnvironmentWithoutInspector(environment),
        /* Room for the gates to stop their scope and return the stands they paused. */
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
      `release stopped at ${outcome.failedStage}. Every stage passes over what is already done: fix the cause and run \`bun run release ${version}\` again.`,
    );
  }
  process.exit(outcome.state === 'failed' ? 1 : 0);
}
