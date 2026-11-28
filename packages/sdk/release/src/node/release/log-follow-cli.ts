#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { NodeReleaseLiveLogReadInputSchema } from '../../release/live-log-contract.ts';
import { runNodeCommandMain } from '../commands/answer.ts';
import {
  createNodeReleaseObservationExporter,
  type NodeReleaseObservationExporter,
} from '../observation/release-exporter.ts';
import { NodeCliUsageError, parseFixedNodeReleaseArguments } from './cli-arguments.ts';

const FollowRequestSchema = NodeReleaseLiveLogReadInputSchema.extend({
  followMs: z.number().int().min(0).max(900_000).default(0),
  pollMs: z.number().int().min(25).max(1_000).default(100),
}).strict();

export async function runNodeReleaseLogFollow(input: {
  args: string[];
  stdin?: string;
  exporter?: NodeReleaseObservationExporter;
  write?: (value: string) => void;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--reference': 'string',
    '--after': 'string',
    '--max-bytes': 'integer',
    '--max-lines': 'integer',
    '--follow-ms': 'integer',
    '--poll-ms': 'integer',
    '--raw': 'flag',
  });
  const fromStdin = input.stdin?.trim()
    ? JSON.parse(input.stdin)
    : input.args.length === 0 && !process.stdin.isTTY
      ? JSON.parse(await Bun.stdin.text())
      : {};
  const followed = FollowRequestSchema.safeParse({
    ...fromStdin,
    ...(options['--reference'] ? { reference: options['--reference'] } : {}),
    ...(options['--after'] ? { after: options['--after'] } : {}),
    ...(options['--max-bytes'] ? { maxBytes: options['--max-bytes'] } : {}),
    ...(options['--max-lines'] ? { maxLines: options['--max-lines'] } : {}),
    ...(options['--follow-ms'] !== undefined ? { followMs: options['--follow-ms'] } : {}),
    ...(options['--poll-ms'] !== undefined ? { pollMs: options['--poll-ms'] } : {}),
  });
  if (!followed.success) {
    const issue = followed.error.issues[0];
    throw new NodeCliUsageError(
      `the follow request is refused${issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : ''}: ${issue?.message ?? 'it is not valid'}`,
      null,
    );
  }
  const request = followed.data;
  const exporter = input.exporter ?? createNodeReleaseObservationExporter();
  const write = input.write ?? console.log;
  const now = input.now ?? Date.now;
  const wait =
    input.wait ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const deadline = now() + request.followMs;
  let after = request.after;
  do {
    await exporter.reconcile();
    const result = await exporter.readLiveLog({
      reference: request.reference,
      after,
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
    });
    /*
     * The installed StitchWire profile is an NDJSON stream, whose producer
     * contract is an envelope rather than an arbitrary JSON payload.  The
     * cursor in that envelope is the owner-issued cursor the next request can
     * actually resume from; no transport-local sequence is invented here.
     * `--raw` remains a deliberately separate local diagnostic surface.
     */
    const encoded = JSON.stringify(result);
    if (options['--raw']) write(encoded);
    else {
      const cursor =
        ('nextCursor' in result ? result.nextCursor : after) ??
        `nfc1_${createHash('sha256').update(encoded).digest('base64url')}`;
      write(JSON.stringify({ data: encoded, cursor }));
    }
    if ('nextCursor' in result) after = result.nextCursor;
    if (
      result.status === 'ended' ||
      result.status === 'expired' ||
      result.status === 'gap' ||
      result.status === 'denied' ||
      result.status === 'unavailable' ||
      request.followMs === 0 ||
      now() >= deadline
    )
      break;
    await wait(Math.min(request.pollMs, Math.max(0, deadline - now())));
  } while (now() <= deadline);
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain(
    'node-release-log-follow',
    () => runNodeReleaseLogFollow({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
