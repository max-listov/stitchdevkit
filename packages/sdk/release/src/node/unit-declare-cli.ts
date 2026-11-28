#!/usr/bin/env bun

import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { readTextOrNull } from '../../../src/index.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import {
  NodeThirdPartyDeclarationSchema,
  nodeThirdPartyDeclarationFile,
  removeNodeThirdPartyDeclaration,
  writeNodeThirdPartyDeclaration,
} from '../runtime/driver/third-party.ts';
import {
  NodeUnitDeclarationSchema,
  nodeUnitDeclarationFile,
  removeNodeUnitDeclaration,
  writeNodeUnitDeclaration,
} from '../runtime/target/unit-declarations.ts';
import { runNodeCommandMain } from './commands/answer.ts';
import {
  NodeCliUsageError,
  nodeOption,
  parseFixedNodeReleaseArguments,
} from './release/cli-arguments.ts';

type DeclarationStatus =
  | 'would-write'
  | 'written'
  | 'would-remove'
  | 'removed'
  | 'absent';
type UnitDeclarationAnswer =
  | {
      schema: 'node-unit-declaration-answer/v1';
      status: DeclarationStatus;
      repositoryId: string;
      file: string;
      units: number;
    }
  | {
      schema: 'node-third-party-declaration-answer/v1';
      status: DeclarationStatus;
      declaredBy: string;
      file: string;
      units: number;
    };

/** What a removal names; a value outside these bounds is refused before the node is read. */
const REMOVED_REPOSITORY = z.string().min(1).max(200);
const REMOVED_THIRD_PARTY = z.string().min(1).max(256);

/**
 * A product installer's own statement that these units on this node are its.
 *
 * Run by that installer, as root, on the node itself: no remote caller, no release,
 * no engine. `--declaration <file>` replaces the whole set this repository declared
 * here, so an update that drops a unit drops its claim; `--remove <repositoryId>`
 * withdraws every claim and the units go back to `unknown`. `--check` validates and
 * answers without writing, because the first question about a declaration is what
 * it would change.
 *
 * The same command takes an operator's `node-third-party-declaration/v1`, told
 * apart by its `schema`: somebody else's software this operator put on the node.
 * `--remove-third-party <declaredBy>` withdraws it.
 */

export async function runNodeUnitDeclare(input: {
  args: string[];
  targetRoot?: string;
  write?: (value: string) => void;
}): Promise<void> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--declaration': 'string',
    '--remove': 'string',
    '--remove-third-party': 'string',
    '--check': 'flag',
    '--format': 'string',
  });
  const format = nodeOption(z.enum(['human', 'json']), options, '--format', 'human');
  const declarationFile = options['--declaration'];
  const removal = options['--remove'];
  const thirdPartyRemoval = options['--remove-third-party'];
  /* A value the command would refuse is refused before the node is read. */
  if (removal !== undefined) nodeOption(REMOVED_REPOSITORY, options, '--remove');
  if (thirdPartyRemoval !== undefined)
    nodeOption(REMOVED_THIRD_PARTY, options, '--remove-third-party');
  if (
    [declarationFile, removal, thirdPartyRemoval].filter((value) => value !== undefined)
      .length !== 1
  )
    throw new NodeCliUsageError(
      'node-unit-declare takes exactly one of --declaration, --remove or --remove-third-party',
      null,
    );
  const profile = await readHostAppsProfile(
    input.targetRoot
      ? {
          profileFile: hostAppsPlatformPaths({ targetRoot: input.targetRoot })
            .profileFile,
        }
      : {},
  );
  const check = options['--check'] !== undefined;
  const write = input.write ?? console.log;
  let answer: UnitDeclarationAnswer;
  const raw: unknown =
    declarationFile === undefined
      ? undefined
      : JSON.parse(await readFile(String(declarationFile), 'utf8'));
  const thirdParty =
    raw !== undefined &&
    z.object({ schema: z.literal('node-third-party-declaration/v1') }).safeParse(raw)
      .success
      ? NodeThirdPartyDeclarationSchema.parse(raw)
      : null;
  if (thirdParty !== null) {
    answer = {
      schema: 'node-third-party-declaration-answer/v1',
      status: check ? 'would-write' : 'written',
      declaredBy: thirdParty.declaredBy,
      file: check
        ? nodeThirdPartyDeclarationFile(profile.stateRoot, thirdParty.declaredBy)
        : await writeNodeThirdPartyDeclaration(profile.stateRoot, thirdParty),
      units: thirdParty.software.reduce((sum, entry) => sum + entry.units.length, 0),
    };
  } else if (thirdPartyRemoval !== undefined) {
    const declaredBy = nodeOption(REMOVED_THIRD_PARTY, options, '--remove-third-party');
    const file = nodeThirdPartyDeclarationFile(profile.stateRoot, declaredBy);
    const present = (await readTextOrNull(file)) !== null;
    const removed =
      check || !present
        ? { removed: present }
        : await removeNodeThirdPartyDeclaration(profile.stateRoot, declaredBy);
    answer = {
      schema: 'node-third-party-declaration-answer/v1',
      status: !removed.removed ? 'absent' : check ? 'would-remove' : 'removed',
      declaredBy,
      file,
      units: 0,
    };
  } else if (raw !== undefined) {
    const declaration = NodeUnitDeclarationSchema.parse(raw);
    answer = {
      schema: 'node-unit-declaration-answer/v1',
      status: check ? 'would-write' : 'written',
      repositoryId: declaration.repositoryId,
      file: check
        ? nodeUnitDeclarationFile(profile.stateRoot, declaration.repositoryId)
        : await writeNodeUnitDeclaration(profile.stateRoot, declaration),
      units: declaration.units.length,
    };
  } else {
    const repositoryId = nodeOption(REMOVED_REPOSITORY, options, '--remove');
    const file = nodeUnitDeclarationFile(profile.stateRoot, repositoryId);
    const present = (await readTextOrNull(file)) !== null;
    const removed =
      check || !present
        ? { removed: present }
        : await removeNodeUnitDeclaration(profile.stateRoot, repositoryId);
    answer = {
      schema: 'node-unit-declaration-answer/v1',
      status: !removed.removed ? 'absent' : check ? 'would-remove' : 'removed',
      repositoryId,
      file,
      units: 0,
    };
  }
  write(
    format === 'json'
      ? JSON.stringify(answer)
      : `${answer.status} ${answer.schema === 'node-unit-declaration-answer/v1' ? answer.repositoryId : `third-party of ${answer.declaredBy}`} at ${answer.file}${answer.units > 0 ? ` (${answer.units} unit(s))` : ''}`,
  );
}

if (import.meta.main)
  await runNodeCommandMain('node-unit-declare', () =>
    runNodeUnitDeclare({ args: Bun.argv.slice(2) }),
  );
