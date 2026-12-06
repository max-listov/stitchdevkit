import path from 'node:path';
import { z } from 'zod';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  nodeOption,
  parseFixedNodeReleaseArguments,
} from '../node/release/cli-arguments.ts';
import { openPublicationTail, publicationHeadPage } from './runs-cursor.ts';

/*
 * The poll at the head of the ledger, answered before the ledger is loaded.
 *
 * A consumer that learns about publications polls with the last cursor it saw,
 * and nearly every answer is that nothing follows it. Measured on a development
 * node, 2026-09-29: that answer was 128 bytes and cost 0.47 s of CPU, because it
 * was produced after loading every schema the ledger's fold uses. Whether any
 * record follows the cursor is the journal tail's to say, and needs none of them.
 * Only this module and what it imports may be loaded before the answer, which is
 * why the fold stays behind `publication-runs-read-cli`.
 */

const OPTIONS: Readonly<Record<string, 'string' | 'integer'>> = {
  '--root': 'string',
  '--cursor': 'string',
  '--limit': 'integer',
  '--max-bytes': 'integer',
  '--format': 'string',
  '--version': 'string',
  '--project': 'string',
  '--schema': 'string',
};

function publicationRunsReadOptions(
  args: string[],
): Record<string, string | number | boolean> {
  return parseFixedNodeReleaseArguments(args, OPTIONS);
}

function publicationRunsRoot(
  options: Record<string, string | number | boolean>,
  root?: string,
): string {
  return path.resolve(
    nodeOption(
      z.string().min(1),
      options,
      '--root',
      root ?? hostAppsPlatformPaths({}).publicationRoot,
    ),
  );
}

export async function preparePublicationRead(input: { args: string[]; root?: string }) {
  const options = publicationRunsReadOptions(input.args);
  const root = publicationRunsRoot(options, input.root);
  const format = nodeOption(z.enum(['human', 'json']), options, '--format', 'json');
  if (options['--schema'] === 'v1') {
    throw new Error(
      'publication-runs-read: --schema v1 was removed in 0.291.0; publication-runs/v2 is now the default (--schema v2 remains accepted)',
    );
  }
  nodeOption(z.literal('v2'), options, '--schema', 'v2');
  const limit =
    options['--limit'] === undefined
      ? undefined
      : nodeOption(z.number().int().positive(), options, '--limit');
  const maxBytes =
    options['--max-bytes'] === undefined
      ? undefined
      : nodeOption(z.number().int().positive(), options, '--max-bytes');
  const version =
    options['--version'] === undefined ? undefined : String(options['--version']);
  const projectId =
    options['--project'] === undefined ? undefined : String(options['--project']);
  const cursor = options['--cursor'] === undefined ? null : String(options['--cursor']);
  const tail =
    version === undefined && projectId === undefined
      ? await openPublicationTail({ root, cursor, limit })
      : null;
  const rawHead = format === 'json' && tail !== null ? publicationHeadPage(tail) : null;
  const rawHeadJson = rawHead === null ? null : JSON.stringify(rawHead);
  const head =
    rawHead !== null &&
    rawHeadJson !== null &&
    rawHead.status === 'ok' &&
    maxBytes !== undefined &&
    Buffer.byteLength(rawHeadJson, 'utf8') > maxBytes
      ? JSON.stringify({
          status: 'oversized',
          schema: rawHead.schema,
          maxBytes,
          observedBytes: Buffer.byteLength(rawHeadJson, 'utf8'),
          cursor: tail !== null && tail.status === 'ok' ? tail.ownerCursor : null,
        })
      : rawHeadJson;
  return {
    root,
    format,
    limit,
    maxBytes,
    version,
    projectId,
    tail,
    head,
  };
}

export type PublicationRead = Awaited<ReturnType<typeof preparePublicationRead>>;
