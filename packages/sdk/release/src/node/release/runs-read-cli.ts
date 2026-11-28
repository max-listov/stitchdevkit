#!/usr/bin/env bun
import { z } from 'zod';
import { runNodeCommandMain } from '../commands/answer.ts';
import type { NodeReleaseObservationEvent } from '../observation/release-contract.ts';
import {
  createNodeReleaseObservationExporter,
  NodeReleaseControlSnapshotSchema,
  type NodeReleaseObservationExporter,
} from '../observation/release-exporter.ts';
import { nodeOption, parseFixedNodeReleaseArguments } from './cli-arguments.ts';
import {
  describeNodeReleaseRun,
  foldNodeReleaseRuns,
  NodeReleaseRunSchema,
} from './runs.ts';

export const NodeReleaseRunsReadResultSchema = z.strictObject({
  schema: z.literal('node-release-runs/v2'),
  runs: z.array(NodeReleaseRunSchema),
  controls: z.array(NodeReleaseControlSnapshotSchema),
  events: z.number().int().nonnegative(),
  pages: z.number().int().positive(),
  stoppedBecause: z.string().min(1).nullable(),
  exhausted: z.boolean(),
});
export type NodeReleaseRunsReadResult = z.infer<typeof NodeReleaseRunsReadResultSchema>;

/**
 * What this node believes about the runs in its own lane, as one read.
 *
 * The raw page has always been available and it is the wrong shape for the
 * question people actually ask. "Is this run finished?" is answered by folding
 * events into runs, so every consumer folded them itself — and a fold nobody
 * can diff against the node's own is a second opinion presented as a fact. One
 * page showed a run stopped at stage two of nine with a timer past forty
 * minutes while the node held all twelve of its events, the last terminal, and
 * there was no command that could have settled it.
 *
 * Paging is walked here rather than exposed, because a run spans pages and a
 * fold of one page is not a fold.
 */
/**
 * The two things this read needs, and nothing else.
 *
 * Naming the narrow shape rather than the whole exporter is what lets a caller
 * — a test, a different lane — supply one without asserting its way past the
 * type. A parameter typed wider than its use is a type that has to be lied to.
 */
export interface NodeReleaseRunsLane {
  /** Bring the lane up to date; what it reports about that is not this read's. */
  reconcile: () => Promise<unknown>;
  read: NodeReleaseObservationExporter['read'];
  readControlStatuses?: NodeReleaseObservationExporter['readControlStatuses'];
}

export async function runNodeReleaseRunsRead(input: {
  args: string[];
  exporter?: NodeReleaseRunsLane;
  write?: (value: string) => void;
}): Promise<number> {
  const options = parseFixedNodeReleaseArguments(input.args, {
    '--format': 'string',
    '--pages': 'integer',
  });
  const format = nodeOption(z.enum(['human', 'json']), options, '--format', 'json');
  const maximumPages = nodeOption(
    z.number().int().positive().max(1_000),
    options,
    '--pages',
    50,
  );
  const exporter = input.exporter ?? createNodeReleaseObservationExporter();
  await exporter.reconcile();
  const events: NodeReleaseObservationEvent[] = [];
  let after: string | null = null;
  let pages = 0;
  let stopped: string | null = null;
  while (pages < maximumPages) {
    const page = await exporter.read({ after, limit: 500 });
    pages += 1;
    if (page.status !== 'ok') {
      /*
       * A non-ok page is the lane refusing to continue, and walking past it
       * would present a fold of half a journal as a fold of the journal.
       */
      stopped = page.status;
      break;
    }
    events.push(...page.records);
    if (page.records.length === 0 || page.nextCursor === after) break;
    after = page.nextCursor;
  }
  const runs = foldNodeReleaseRuns(events);
  const controls = (await exporter.readControlStatuses?.()) ?? [];
  const result = NodeReleaseRunsReadResultSchema.parse({
    schema: 'node-release-runs/v2',
    runs,
    controls,
    events: events.length,
    pages,
    stoppedBecause: stopped,
    exhausted: stopped === null && pages < maximumPages,
  });
  (input.write ?? console.log)(
    format === 'json'
      ? JSON.stringify(result)
      : [
          /*
           * The refusal comes first and comes even when nothing folded. An
           * empty answer produced by a lane that would not be read looks
           * exactly like an empty lane, and that is how a reader concludes a
           * run never happened when its record was merely unread.
           */
          ...(stopped === null
            ? []
            : [`⚠ the walk stopped early: the lane answered ${stopped}`]),
          ...controls
            .filter(({ control }) => control.status !== 'idle')
            .map(({ identity, control }) =>
              control.status === 'idle'
                ? ''
                : `${identity.projectId}/${identity.deploymentId}: ${control.status} ${control.control.sha.slice(0, 12)} ${control.control.stage}; silent ${control.silentForMs}ms (declared ${control.expectedSilenceMs}ms)`,
            ),
          ...(runs.length === 0 && stopped === null
            ? ['no release runs recorded on this node']
            : runs.map(describeNodeReleaseRun)),
        ].join('\n'),
  );
  return 0;
}

if (import.meta.main)
  await runNodeCommandMain(
    'node-release-runs-read',
    () => runNodeReleaseRunsRead({ args: Bun.argv.slice(2) }),
    { exit: true },
  );
