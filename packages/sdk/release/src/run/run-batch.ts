import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import { withRunLine } from './admission-queue.ts';
import { RunWorkloadError } from './workload/errors.ts';

/**
 * A batch: several sessions write in one repository, and one of them runs what takes a place.
 *
 * Twelve sessions in one tree each proved their own change, and every edit of a neighbour made the proof
 * old: 80 hours in the line for 13 hours of work in one day. A rule in words did not hold, so the line
 * holds it (`run-batch-rule.ts`). A batch belongs to a repository and not to a directory: a copy of the
 * tree is the same work. A file of its own, for an earlier DevKit on the machine reads the others strictly.
 */
export const RunBatchSchema = z.object({
  id: z.uuid(),
  /** What the passport of the tree calls its repository. */
  repository: z.string().min(1).max(200),
  project: z.string().min(1).nullable(),
  /** The one session that starts runs; its id outlives a new name where the session has one. */
  lead: z.object({
    address: z.string().min(1).max(160),
    sessionId: z.string().min(1).max(160).nullable(),
  }),
  openedAt: UtcInstantSchema,
  openedBy: ActorSchema.nullable(),
  /** After it nothing new is written, only what is red is repaired; said, and judged by nobody. */
  stopAt: UtcInstantSchema.nullable(),
  /** Since when the common checks run, and about until when; `null` while the batch is written. */
  checks: z
    .object({ startedAt: UtcInstantSchema, until: UtcInstantSchema.nullable() })
    .nullable(),
  /** Labels every session may start: a common check that takes seconds. */
  openToAll: z.array(z.string().min(1).max(48)),
  /** The document the checks of the batch are written in. */
  list: z.string().min(1).max(512).nullable(),
});
export type RunBatch = z.infer<typeof RunBatchSchema>;

/** The open batches of a node, and what `devkit batch --json` answers. */
export const RunBatchesSchema = z.object({
  schema: z.literal('run-batches/v1'),
  batches: z.array(RunBatchSchema),
});

const batchesFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-batches.json');

/** The open batches of the node. A file that does not parse is refused by name, never read as «no batch». */
export async function readRunBatches(stateRoot: string): Promise<RunBatch[]> {
  const file = batchesFile(stateRoot);
  const raw = await readFile(file, 'utf8').catch((cause: unknown) => {
    if (isMissing(cause)) return null;
    throw new RunWorkloadError('run-batches-unreadable', 'batches IO failed', { cause });
  });
  if (raw === null) return [];
  const parsed = RunBatchesSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success)
    throw new RunWorkloadError(
      'run-batches-unreadable',
      `${file} is not run-batches/v1`,
      { cause: parsed.error },
    );
  return parsed.data.batches;
}

/** Change the batches under the admission lock, so two sessions that open one at once make one. */
async function changeRunBatches(
  stateRoot: string,
  change: (batches: readonly RunBatch[]) => RunBatch[],
): Promise<void> {
  await withRunLine({ stateRoot }, async () => {
    const batches = change(await readRunBatches(stateRoot));
    await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
    await writeFileAtomic(
      batchesFile(stateRoot),
      `${JSON.stringify(RunBatchesSchema.parse({ schema: 'run-batches/v1', batches }), null, 2)}\n`,
      { mode: 0o640, durability: 'directory' },
    );
  });
}

/** Whoever changes a batch: a session by its address and id, or a person. */
export interface BatchSession {
  readonly address: string | null;
  readonly sessionId: string | null;
  readonly isPerson: boolean;
}

const nameIn = (address: string): string => address.split('#', 1)[0] ?? address;
const idIn = (address: string): string | null => address.split('#')[1] ?? null;

/** Whether a session is the lead: by the ids of both when they are known, and by the name otherwise. */
export function isLeadOf(
  { lead }: Pick<RunBatch, 'lead'>,
  { address, sessionId }: Pick<BatchSession, 'address' | 'sessionId'>,
): boolean {
  const leads = lead.sessionId ?? idIn(lead.address);
  const asks = sessionId ?? (address === null ? null : idIn(address));
  if (leads !== null && asks !== null) return leads === asks;
  return address !== null && nameIn(address) === nameIn(lead.address);
}

function refuseUnlessLead(batch: RunBatch, by: BatchSession, word: string | null): void {
  if (by.isPerson || word !== null || isLeadOf(batch, by)) return;
  throw new RunWorkloadError(
    'run-batch-of-another-lead',
    `the batch of ${batch.repository} is led by ${batch.lead.address} since ${batch.openedAt}: write to that session, or name the message of the person that gives it to you with --source`,
  );
}

type AskedBatch = Pick<
  RunBatch,
  'repository' | 'project' | 'lead' | 'openedBy' | 'stopAt' | 'openToAll' | 'list'
>;

/** Open the batch of a repository, or say it anew: what was open keeps its id and the time it began. */
export async function openRunBatch(input: {
  stateRoot: string;
  batch: AskedBatch;
  by: BatchSession;
  /** The message or recording of the person that hands an open batch to another lead. */
  word: string | null;
  now?: () => Date;
}): Promise<RunBatch> {
  let opened: RunBatch | null = null;
  await changeRunBatches(input.stateRoot, (batches) => {
    const before = batches.find(
      ({ repository }) => repository === input.batch.repository,
    );
    if (before) refuseUnlessLead(before, input.by, input.word);
    const made: RunBatch = {
      ...input.batch,
      id: before?.id ?? randomUUID(),
      openedAt: before?.openedAt ?? (input.now ?? (() => new Date()))().toISOString(),
      checks: before?.checks ?? null,
    };
    opened = made;
    return [...batches.filter((batch) => batch !== before), made];
  });
  if (opened === null) throw new Error('run-batch-not-made');
  return opened;
}

async function changeOne(
  input: { stateRoot: string; repository: string; by: BatchSession; word: string | null },
  change: (batch: RunBatch) => RunBatch | null,
): Promise<RunBatch> {
  let changed: RunBatch | null = null;
  await changeRunBatches(input.stateRoot, (batches) => {
    const batch = batches.find(({ repository }) => repository === input.repository);
    if (batch === undefined)
      throw new RunWorkloadError(
        'run-batch-not-open',
        `no batch of ${input.repository} is open on this machine`,
      );
    refuseUnlessLead(batch, input.by, input.word);
    const after = change(batch);
    changed = after ?? batch;
    return batches.flatMap((one) => (one === batch ? (after ?? []) : [one]));
  });
  if (changed === null) throw new Error('run-batch-not-changed');
  return changed;
}

/** The common checks begin, or their end is said anew: heavy work of the others waits for them. */
export async function startBatchChecks(input: {
  stateRoot: string;
  repository: string;
  by: BatchSession;
  word: string | null;
  until: Date | null;
  now?: () => Date;
}): Promise<RunBatch> {
  const now = (input.now ?? (() => new Date()))().toISOString();
  return await changeOne(input, (batch) => ({
    ...batch,
    checks: {
      startedAt: batch.checks?.startedAt ?? now,
      until: input.until?.toISOString() ?? null,
    },
  }));
}

/** The batch is over: everybody starts runs again. */
export async function closeRunBatch(input: {
  stateRoot: string;
  repository: string;
  by: BatchSession;
  word: string | null;
}): Promise<RunBatch> {
  return await changeOne(input, () => null);
}

/** An open batch in the words of a person. */
export function describeRunBatch(
  batch: RunBatch,
  clock: (instant: string) => string,
): string {
  const { checks, stopAt, openToAll, list } = batch;
  return sanitizeTerminalText(
    [
      `batch of ${batch.repository}: led by ${batch.lead.address} since ${clock(batch.openedAt)}`,
      ...(checks === null
        ? stopAt === null
          ? []
          : [`writing stops at ${clock(stopAt)}`]
        : [
            `common checks since ${clock(checks.startedAt)}${checks.until === null ? '' : `, about until ${clock(checks.until)}`}`,
          ]),
      ...(openToAll.length === 0 ? [] : [`open to all: ${openToAll.join(', ')}`]),
      ...(list === null ? [] : [`checks are written in ${list}`]),
    ].join('; '),
  );
}
