import { chmod, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { runProgressModes } from '../../../src/run-progress-files.ts';
import {
  isHostRunProgressRoot,
  refusesRealNodeRoot,
} from '../../../src/run-progress-store.ts';
import { readLiveRuns, readRuns } from '../../../src/run-record.ts';
import type { RunTime } from '../../../src/run-times.ts';
import { nodeStateLockFile, withNodeStateLock } from '../node/state-lock.ts';
import {
  type KeptDelivery,
  KeptDeliverySchema,
  type NodeDeliveries,
  type NodeDelivery,
} from './delivery-contract.ts';
import {
  DELIVERIES_DIRECTORY,
  type DeliveryName,
  deliveryFile,
  openOf,
  readHistories,
  readHistory,
} from './delivery-history.ts';
import { biggestLoss, deliveryTimes, runsOfDelivery } from './delivery-stages.ts';
import { deliveryWaiting } from './delivery-waiting.ts';
import { readNodeQueue } from './node-queue.ts';
import { nodeRunProgressRoot } from './run-history.ts';
import { waitsNow } from './run-waits.ts';

const LOCK = 'deliveries';
/** How many deliveries of a product to a machine are kept. */
const KEPT_DELIVERIES = 100;
/** A delivery nobody ended has broken off when nothing of it has run for this long. */
const SILENT_MS = 12 * 60 * 60 * 1_000;

/** A delivery that cannot be started or ended as asked, in words for the one who asked. */
export class DeliveryRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DeliveryRefusedError';
  }
}

/** Where the node keeps its runs, and what of its present is not in them yet. */
export interface DeliveryNode {
  /** The folder of the node's runs; the one of this machine without it. */
  readonly progressRoot?: string;
  readonly now?: () => Date;
}

/** Change the deliveries of one product to one machine as one step. */
async function changeHistory(
  root: string,
  name: DeliveryName,
  change: (history: readonly KeptDelivery[]) => Promise<readonly KeptDelivery[]>,
): Promise<void> {
  if (refusesRealNodeRoot() && (await isHostRunProgressRoot(root)))
    throw new DeliveryRefusedError(
      'delivery-real-node-refused',
      'this process may not write into the state of the machine it runs on',
    );
  const folder = await orNullWhenAbsent(() => stat(root));
  const visibility = folder && (folder.mode & 0o020) === 0 ? 'private' : 'group';
  const modes = runProgressModes(visibility);
  const mode = visibility === 'group' ? 0o660 : modes.file;
  const directory = path.join(root, DELIVERIES_DIRECTORY);
  /* The folder of the lock too: a lock root made in one of its own shut the other accounts of the node out. */
  await mkdirExactMode(path.dirname(nodeStateLockFile(directory, LOCK)), {
    mode: modes.directory,
    recursive: true,
  });
  await withNodeStateLock({ stateRoot: directory, name: LOCK }, async () => {
    const file = deliveryFile(root, name);
    const history = await readHistory(file);
    if (history === null)
      throw new DeliveryRefusedError(
        'delivery-history-unreadable',
        `${file} was written by another version of DevKit or is damaged; nothing was changed`,
      );
    const deliveries = (await change(history))
      .slice(-KEPT_DELIVERIES)
      .map((delivery) => KeptDeliverySchema.parse(delivery));
    await writeFileAtomic(
      file,
      `${JSON.stringify({ schema: 'delivery-history/v1', deliveries })}\n`,
      { mode, durability: 'none' },
    );
    await chmod(file, mode);
  });
}

/** The runs that wait in the node's line, as runs that would start now. */
async function waitingRuns(now: Date): Promise<RunTime[]> {
  const queue = await readNodeQueue({ now: () => now });
  if (queue.status !== 'ok') return [];
  return queue.waiters.map((waiter) => ({
    schema: 'run-time/v1',
    id: waiter.waitId,
    parentId: null,
    releaseId: null,
    label: waiter.label,
    project: waiter.project,
    cwd: waiter.cwd ?? null,
    repository: null,
    kind: waiter.kind,
    status: 'aborted',
    actor: waiter.actor,
    task: null,
    moreTasks: [],
    deliveries: waiter.deliveries ?? [],
    queuedAt: waiter.waitingSince,
    waited: waitsNow(queue, waiter, now),
    startedAt: now.toISOString(),
    finishedAt: now.toISOString(),
    durationMs: 0,
    failedStep: null,
    steps: [],
    usage: null,
    revision: null,
    sourcesAt: null,
    stepsJudged: false,
    command: null,
    shortPlace: false,
    outOfTurn: null,
    undeclaredResources: null,
  }));
}

/** Every run of the node since an instant: the finished ones, those that go on and those that wait. */
async function runsSince(root: string, since: Date, node: DeliveryNode, now: Date) {
  const kept = (await readRuns(root, { since })).flatMap(({ runs }) => runs);
  const known = new Set(kept.map(({ id }) => id));
  const live = [
    ...(await readLiveRuns(root, now)),
    /* The line belongs to the machine; a folder that was named is not the machine's. */
    ...(node.progressRoot === undefined ? await waitingRuns(now) : []),
  ];
  return [...kept, ...live.filter(({ id }) => !known.has(id))];
}

const rootOf = async (node: DeliveryNode): Promise<string> =>
  node.progressRoot ?? (await nodeRunProgressRoot());

const lastOf = (histories: readonly KeptDelivery[][]): KeptDelivery | undefined =>
  histories
    .flat()
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
    .at(-1);

/** Set out to deliver. What is not said is as it was in the last delivery of the product. */
export async function startDelivery(
  input: {
    project: string;
    product: string;
    machine?: string;
    /** The machine this runs on, for a product that was never delivered. */
    thisMachine: string;
    labels?: readonly string[];
    /** The runs that name it go before the others until it ends. Said of each delivery anew. */
    goesFirst?: boolean;
    since?: Date;
    startedBy: Actor | null;
  },
  node: DeliveryNode = {},
): Promise<KeptDelivery> {
  const root = await rootOf(node);
  const { project, product } = input;
  const { histories } = await readHistories(root);
  const earlier = histories.filter(
    ([first]) => first?.project === project && first.product === product,
  );
  const machine = input.machine ?? lastOf(earlier)?.machine ?? input.thisMachine;
  const last = lastOf(earlier.filter(([first]) => first?.machine === machine));
  const delivery: KeptDelivery = {
    id: crypto.randomUUID(),
    project,
    product,
    machine,
    labels: [...new Set(input.labels ?? last?.labels ?? lastOf(earlier)?.labels ?? [])],
    goesFirst: input.goesFirst ?? false,
    startedAt: (input.since ?? (node.now ?? (() => new Date()))()).toISOString(),
    startedBy: input.startedBy,
    end: null,
  };
  await changeHistory(root, { project, product, machine }, async (history) => {
    const open = openOf(history);
    if (open)
      throw new DeliveryRefusedError(
        'delivery-already-open',
        `${product} to ${machine} is being delivered since ${open.startedAt}; end it with \`devkit delivery end ${product} --build <build>\`, or say that it broke off with \`devkit delivery stop ${product} --reason <why>\``,
      );
    return [...history, delivery];
  });
  return delivery;
}

/** The labels of a delivery that no kept run of its project has: a misspelt one leaves its runs out. */
export async function labelsWithoutRuns(
  { project, labels }: Pick<KeptDelivery, 'project' | 'labels'>,
  node: DeliveryNode = {},
): Promise<string[]> {
  const root = await rootOf(node);
  const known = new Set(
    [
      ...(await readRuns(root, {})).flatMap(({ runs }) => runs),
      ...(await readLiveRuns(root, new Date())),
    ].flatMap((run) => (run.project === project ? [run.label] : [])),
  );
  return labels.filter((label) => !known.has(label));
}

export interface DeliveryEnd {
  readonly state: 'installed' | 'broken-off';
  readonly at?: Date;
  readonly build?: string;
  readonly reason?: string;
  /** Runs of the delivery that another machine kept. */
  readonly runs?: readonly RunTime[];
}

/** The deliveries of a product nobody has ended, one that went silent among them. */
export async function openDeliveries(
  input: { project: string; product: string; machine?: string },
  node: DeliveryNode = {},
): Promise<KeptDelivery[]> {
  const { histories } = await readHistories(await rootOf(node));
  return histories.flatMap((history) => {
    const found = openOf(history);
    return found &&
      found.project === input.project &&
      found.product === input.product &&
      (input.machine === undefined || found.machine === input.machine)
      ? [found]
      : [];
  });
}

/** The open delivery of a product, to the machine named or to the only one it is being delivered to. */
export async function openDelivery(
  input: { project: string; product: string; machine?: string },
  node: DeliveryNode = {},
): Promise<KeptDelivery> {
  const open = await openDeliveries(input, node);
  const [only, ...others] = open;
  if (only === undefined)
    throw new DeliveryRefusedError(
      'delivery-not-open',
      `no delivery of ${input.product}${input.machine === undefined ? '' : ` to ${input.machine}`} is open; start one with \`devkit delivery start ${input.product}\``,
    );
  if (others.length > 0)
    throw new DeliveryRefusedError(
      'delivery-machine-required',
      `${input.product} is being delivered to ${open.map(({ machine }) => machine).join(' and ')}; name one with --machine`,
    );
  return only;
}

/** The ids of the open deliveries a run names: by product, or by the id itself, which another machine keeps. */
export async function namedDeliveries(
  project: string | null,
  names: readonly string[],
  node: DeliveryNode = {},
): Promise<{ ids: string[]; notOpen: string[] }> {
  const { histories } = await readHistories(await rootOf(node));
  const open = histories.flatMap((history) => openOf(history) ?? []);
  const ids = new Set<string>();
  const notOpen: string[] = [];
  for (const name of names) {
    if (z.uuid().safeParse(name).success) {
      ids.add(name);
      continue;
    }
    const found = open.filter(
      (delivery) => delivery.project === project && delivery.product === name,
    );
    for (const { id } of found) ids.add(id);
    if (found.length === 0) notOpen.push(name);
  }
  return { ids: [...ids], notOpen };
}

/** End an open delivery, and keep what its runs say of it. */
export async function endDelivery(
  delivery: KeptDelivery,
  end: DeliveryEnd,
  node: DeliveryNode = {},
): Promise<NodeDelivery> {
  const root = await rootOf(node);
  const now = (node.now ?? (() => new Date()))();
  const at = end.at ?? now;
  const startedAt = new Date(delivery.startedAt);
  if (at.getTime() < startedAt.getTime() || at.getTime() > now.getTime())
    throw new DeliveryRefusedError(
      'delivery-end-out-of-range',
      `it started ${delivery.startedAt} and cannot have ended ${at.toISOString()}`,
    );
  const runs = [...(await runsSince(root, startedAt, node, now)), ...(end.runs ?? [])];
  const own = runsOfDelivery(delivery, runs, at);
  const times = deliveryTimes(own, startedAt, at);
  const ended: KeptDelivery = {
    ...delivery,
    end: {
      state: end.state,
      at: at.toISOString(),
      build: end.build ?? null,
      reason: end.reason ?? null,
      ...times,
      waiting: deliveryWaiting(delivery, own, times.spans),
    },
  };
  let before: readonly KeptDelivery[] = [];
  await changeHistory(root, delivery, async (history) => {
    const index = history.findIndex(({ id, end: said }) => id === delivery.id && !said);
    if (index === -1)
      throw new DeliveryRefusedError(
        'delivery-not-open',
        `the delivery of ${delivery.product} to ${delivery.machine} was ended by somebody else`,
      );
    before = history.slice(0, index);
    return history.with(index, ended);
  });
  return answerOf(ended, before, [], now);
}

const installedStages = (history: readonly KeptDelivery[]) =>
  history.flatMap(({ end }) => (end?.state === 'installed' ? [end.stages] : []));

function answerOf(
  delivery: KeptDelivery,
  before: readonly KeptDelivery[],
  runs: readonly RunTime[],
  now: Date,
): NodeDelivery {
  const { end, ...kept } = delivery;
  const startedAt = new Date(delivery.startedAt);
  const own = end === null ? runsOfDelivery(delivery, runs, now) : [];
  const lastSign = Math.max(
    startedAt.getTime(),
    ...own.map(({ finishedAt }) => Date.parse(finishedAt)),
  );
  const silent = end === null && now.getTime() - lastSign > SILENT_MS;
  const until = end === null ? (silent ? new Date(lastSign) : now) : new Date(end.at);
  const { stages, spans } = end ?? deliveryTimes(own, startedAt, until);
  return {
    ...kept,
    state: end?.state ?? (silent ? 'broken-off' : 'open'),
    endedAt: end === null && !silent ? null : until.toISOString(),
    durationMs: Math.max(0, until.getTime() - startedAt.getTime()),
    build: end?.build ?? null,
    reason:
      end?.reason ??
      (silent ? 'nobody ended it, and nothing of it has run for half a day' : null),
    stages,
    spans,
    waiting: end === null ? deliveryWaiting(delivery, own, spans) : end.waiting,
    biggestLoss: biggestLoss(stages, installedStages(before)),
  };
}

/**
 * The deliveries this node keeps, the last one started first: each with its stages, which add up to its time,
 * and the stage that lost the most. An open one is told as it stands now. `limit` is of each product and
 * machine. A store that cannot be read is thrown and is not an empty answer.
 */
export async function readNodeDeliveries(
  input: DeliveryNode & {
    project?: string;
    product?: string;
    machine?: string;
    limit?: number;
  } = {},
): Promise<NodeDeliveries> {
  const root = await rootOf(input);
  const now = (input.now ?? (() => new Date()))();
  const { histories, unreadable } = await readHistories(root);
  const asked = histories.filter(
    ([first]) =>
      first !== undefined &&
      (input.project === undefined || first.project === input.project) &&
      (input.product === undefined || first.product === input.product) &&
      (input.machine === undefined || first.machine === input.machine),
  );
  const since = asked
    .flatMap((history) => openOf(history)?.startedAt ?? [])
    .sort()
    .at(0);
  const runs =
    since === undefined ? [] : await runsSince(root, new Date(since), input, now);
  return {
    schema: 'node-deliveries/v1',
    deliveries: asked
      .flatMap((history) =>
        history
          .map((delivery, index) =>
            answerOf(delivery, history.slice(0, index), runs, now),
          )
          .slice(input.limit === undefined ? 0 : -input.limit),
      )
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt)),
    unreadable,
  };
}
