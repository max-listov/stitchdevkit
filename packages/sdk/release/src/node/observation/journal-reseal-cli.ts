#!/usr/bin/env bun
import path from 'node:path';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  NodeCliUsageError,
  parseFixedNodeReleaseArguments,
} from '../release/cli-arguments.ts';
import { resealObservationJournal } from './journal-regression.ts';

/**
 * The owner's command for a deployment whose journal went back behind what the node read of it —
 * its root removed, or removed and made again by the next release: the node seals the lost part
 * with a `gap` its consumers read and follows the journal at the root from its start. The caller
 * names a deployment, never a path.
 */
export async function runObservationJournalResealCli(input: {
  args: string[];
  /** The node's observation state root; absent means the installed one. */
  stateRoot?: string;
  /** The node's catalog; absent means the installed one. */
  catalogFile?: string;
  write?: (value: string) => void;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--project': 'string',
    '--deployment': 'string',
    '--environment': 'string',
    '--dry-run': 'flag',
  });
  const named = ReleaseObservationIdentitySchema.safeParse({
    schemaVersion: 1,
    projectId: options['--project'],
    deploymentId: options['--deployment'],
    environment: options['--environment'],
  });
  if (!named.success)
    throw new NodeCliUsageError(
      '--project, --deployment and --environment name the deployment whose journal is resealed',
      null,
    );
  const installed = hostAppsPlatformPaths({});
  const result = await resealObservationJournal({
    stateRoot: input.stateRoot ?? installed.observationStateRoot,
    catalogFile: input.catalogFile ?? path.join(installed.stateRoot, 'catalog.json'),
    identity: named.data,
    ...(options['--dry-run'] === undefined ? {} : { dryRun: true }),
  });
  const write = input.write ?? console.log;
  if (result.status === 'refused') {
    write(`✗ observation-journal-reseal refused (${result.reason}): ${result.detail}`);
    return 1;
  }
  write(
    result.status === 'would-reseal'
      ? `observation-journal-reseal --dry-run: would seal what the node read through ${result.sealedThrough} and follow the journal from ${result.firstAvailableOwnerCursor ?? 'its first record'}; nothing was changed`
      : `✓ sealed what the node read through ${result.sealedThrough}; the node follows the journal from ${result.firstAvailableOwnerCursor ?? 'its first record'}`,
  );
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain(
    'observation-journal-reseal',
    () => runObservationJournalResealCli({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
