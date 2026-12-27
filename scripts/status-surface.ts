import { z } from 'zod';
import { describeNodeReleaseRollout } from '../packages/sdk/release/src/node/update/presentation.ts';
import {
  type NodeUpdateScheduler,
  NodeUpdateSchedulerSchema,
} from '../packages/sdk/release/src/node/update/scheduler-contract.ts';
import { parseJsonOrNull } from '../packages/sdk/src/json-text.ts';
import { UtcInstantSchema } from '../packages/sdk/src/wire-primitives.ts';
import {
  type FleetNode,
  type Line,
  type ReadCommand,
  readOnNode,
} from './status-line.ts';

/**
 * Which generation each node actually serves, as opposed to which one is published.
 *
 * The channel line answers «what did DevKit publish», and that is not the same question as
 * «what does this node run»: the release says 0.93.0 while `/usr/local/bin/apps` may still
 * resolve into the generation before it. Nothing measured the second question once, and
 * `current` stayed a version behind for forty-four hours under a status that read all green.
 *
 * Compared against the PUBLISHED version rather than against `package.json`: between releases
 * the working tree is deliberately ahead of the fleet, and a line that reddened on every bump
 * would be red for most of the life of the repository.
 */
const SURFACE_ROOT = '/usr/local/lib/stitchdevkit';
const NODE_STATUS_TIMEOUT_SECONDS = 4;
const NODE_STATUS_MAX_BYTES = 262_144;

const NodeStatusRolloutSchema = z.object({
  schema: z.literal('node-update-status/v1'),
  automaticUpdates: z.object({
    manager: NodeUpdateSchedulerSchema.shape.manager,
    status: NodeUpdateSchedulerSchema.shape.status,
    intervalSeconds: NodeUpdateSchedulerSchema.shape.intervalSeconds,
    nextRunAt: NodeUpdateSchedulerSchema.shape.nextRunAt,
  }),
  hold: z.object({ reason: z.string() }).nullable(),
  source: z.object({ kind: z.string().min(1) }).nullable(),
  lastUpdate: z
    .object({
      checkedAt: UtcInstantSchema,
    })
    .nullable()
    .optional(),
});

/**
 * `readlink` and not the newest version directory: `current` is what the commands in
 * `/usr/local/bin` resolve through, and a directory name is only a guess at what runs.
 *
 * The link is read twice, plainly and with `-e`, because those are two different facts and the
 * first one alone reads green on a broken surface: `readlink` prints the target of a DANGLING
 * link just as happily as a live one. `-e` refuses unless every component exists, so the two
 * together say both what the link claims and whether it lands anywhere. When `devkit` is
 * present, `devkit status --json` is queried with a tight bound so a missing, hanging, or
 * unreadable status never prevents the link answer from completing. The last line tells an
 * answer from a hop that printed nothing.
 */
const NODE_QUESTION = [
  `echo "apps=$(readlink ${SURFACE_ROOT}/apps/current 2>/dev/null)"`,
  `echo "appsPresent=$(readlink -e ${SURFACE_ROOT}/apps/current 2>/dev/null)"`,
  'devkitBin=$(command -v devkit 2>/dev/null || true)',
  'if [ -z "$devkitBin" ] && [ -x /usr/local/bin/devkit ]; then devkitBin=/usr/local/bin/devkit; fi',
  'if [ -n "$devkitBin" ]; then',
  '  if command -v timeout >/dev/null 2>&1; then',
  `    statusJson=$(timeout ${NODE_STATUS_TIMEOUT_SECONDS} "$devkitBin" status --json 2>/dev/null | head -c ${NODE_STATUS_MAX_BYTES} | tr '\\r\\n' '  ')`,
  '  else',
  `    statusJson=$("$devkitBin" status --json 2>/dev/null | head -c ${NODE_STATUS_MAX_BYTES} | tr '\\r\\n' '  ')`,
  '  fi',
  `  if [ -n "$statusJson" ]; then printf 'statusJson=%s\\n' "$statusJson"; fi`,
  'fi',
  'echo answered=yes',
].join('\n');

type SurfaceReading = {
  readonly label: string;
  /** The version `current` resolves to; `null` when there is no surface at all. */
  readonly installed: string | null;
  /** The published version this node must carry. Ignored when `unreadable` is set. */
  readonly expected: string | null;
  /** Whether the link lands on something that exists. */
  readonly present?: boolean;
  /** Why this node could not be asked. */
  readonly unreadable?: string;
  /** Active automatic-update scheduler reported by the node, when available. */
  readonly automaticUpdates?: Pick<
    NodeUpdateScheduler,
    'manager' | 'status' | 'intervalSeconds' | 'nextRunAt'
  > | null;
  /** Active hold reported by the node, when available. */
  readonly hold?: { readonly reason: string } | null;
  /** Whether the node declares an update source (defaults to true when scheduler is passed). */
  readonly sourceConfigured?: boolean;
  /** Timestamp of the node's last update check, used when projecting systemd cadence. */
  readonly lastCheckedAt?: string | null;
  /** Clock override for deterministic rollout formatting. */
  readonly now?: Date;
};

function classifyReading(
  reading: SurfaceReading,
): { kind: 'ok' } | { kind: 'fault' | 'self-updating'; text: string } {
  const { label, installed, expected } = reading;
  if (installed !== null && reading.present === false) {
    return {
      kind: 'fault',
      text: `${label} resolves to ${installed}, and nothing is there`,
    };
  }
  if (installed === expected) return { kind: 'ok' };
  if (
    expected !== null &&
    reading.automaticUpdates &&
    reading.automaticUpdates.status === 'scheduled' &&
    (reading.hold ?? null) === null &&
    reading.sourceConfigured !== false
  ) {
    const rollout = describeNodeReleaseRollout({
      label,
      expectedVersion: expected,
      status: {
        installedVersion: installed,
        hold: null,
        source: true,
        automaticUpdates: reading.automaticUpdates,
        ...(reading.lastCheckedAt
          ? { lastUpdate: { checkedAt: reading.lastCheckedAt } }
          : {}),
      },
      ...(reading.now ? { now: reading.now } : {}),
    });
    return { kind: 'self-updating', text: rollout.line };
  }
  if (installed === null) {
    return { kind: 'fault', text: `${label} has none, expected ${expected}` };
  }
  return { kind: 'fault', text: `${label} ${installed}, expected ${expected}` };
}

/** One line for one surface across the nodes asked: a node that lags is bad unless its own timer will update it. */
export function interpretSurface(input: {
  subject: string;
  readings: readonly SurfaceReading[];
}): Line {
  const { subject, readings } = input;
  if (readings.length === 0) {
    return { subject, state: 'unknown', detail: 'no node to ask' };
  }
  const unreadable = readings.filter((reading) => reading.unreadable !== undefined);
  const faults: string[] = [];
  const selfUpdating: string[] = [];
  for (const reading of readings) {
    if (reading.unreadable !== undefined) continue;
    const classified = classifyReading(reading);
    if (classified.kind === 'fault') faults.push(classified.text);
    else if (classified.kind === 'self-updating') selfUpdating.push(classified.text);
  }
  const said = [
    ...faults,
    ...selfUpdating,
    ...unreadable.map((reading) => `${reading.label}: ${reading.unreadable}`),
  ];
  if (faults.length > 0) return { subject, state: 'bad', detail: said.join('; ') };
  if (selfUpdating.length > 0 || unreadable.length > 0)
    return { subject, state: 'unknown', detail: said.join('; ') };
  const versions = new Map<string, string[]>();
  for (const reading of readings) {
    const key = reading.installed ?? 'none';
    versions.set(key, [...(versions.get(key) ?? []), reading.label]);
  }
  return {
    subject,
    state: 'ok',
    detail: [...versions]
      .map(([version, labels]) => `${version} on ${labels.join(', ')}`)
      .join('; '),
  };
}

interface ParsedNodeStatusRollout {
  readonly automaticUpdates: Pick<
    NodeUpdateScheduler,
    'manager' | 'status' | 'intervalSeconds' | 'nextRunAt'
  >;
  readonly hold: { readonly reason: string } | null;
  readonly sourceConfigured: boolean;
  readonly lastCheckedAt: string | null;
}

function parseNodeStatusRollout(raw: string | undefined): ParsedNodeStatusRollout | null {
  if (!raw) return null;
  const parsed = NodeStatusRolloutSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) return null;
  const { automaticUpdates, hold, source, lastUpdate } = parsed.data;
  return {
    automaticUpdates: {
      manager: automaticUpdates.manager,
      status: automaticUpdates.status,
      intervalSeconds: automaticUpdates.intervalSeconds,
      ...(automaticUpdates.nextRunAt === undefined
        ? {}
        : { nextRunAt: automaticUpdates.nextRunAt }),
    },
    hold: hold === null ? null : { reason: hold.reason },
    sourceConfigured: source !== null,
    lastCheckedAt: lastUpdate?.checkedAt ?? null,
  };
}

export function interpretNodeAnswer(out: string): {
  apps: string | null;
  appsPresent: boolean;
  answered: boolean;
  automaticUpdates?: Pick<
    NodeUpdateScheduler,
    'manager' | 'status' | 'intervalSeconds' | 'nextRunAt'
  >;
  hold?: { readonly reason: string } | null;
  sourceConfigured?: boolean;
  lastCheckedAt?: string | null;
} {
  const fields = new Map<string, string>();
  for (const line of out.split('\n')) {
    const split = line.indexOf('=');
    if (split > 0) fields.set(line.slice(0, split), line.slice(split + 1).trim());
  }
  const target = fields.get('apps') ?? '';
  const rollout = parseNodeStatusRollout(fields.get('statusJson'));
  return {
    apps: target === '' ? null : (target.split('/').pop() ?? null),
    appsPresent: (fields.get('appsPresent') ?? '') !== '',
    answered: fields.get('answered') === 'yes',
    ...(rollout ?? {}),
  };
}

/** The installed surface of every node asked, against the published version. */
export async function readSurfaces(
  run: ReadCommand,
  input: { published: string | null; nodes: readonly FleetNode[]; now?: Date },
): Promise<Line[]> {
  /* Without the published version there is nothing to compare a node to. */
  if (input.published === null)
    return [
      { subject: 'apps', state: 'unknown', detail: 'published version unreadable' },
    ];
  const answers = await Promise.all(
    input.nodes.map(async (node) => ({
      node,
      read: await readOnNode(run, node, NODE_QUESTION),
    })),
  );
  const apps: SurfaceReading[] = answers.map(({ node, read }) => {
    const answer = read.code === 0 ? interpretNodeAnswer(read.out) : null;
    return answer === null || !answer.answered
      ? {
          label: node.label,
          installed: null,
          expected: null,
          unreadable: 'node did not answer',
        }
      : {
          label: node.label,
          installed: answer.apps,
          expected: input.published,
          present: answer.appsPresent,
          ...(answer.automaticUpdates === undefined
            ? {}
            : { automaticUpdates: answer.automaticUpdates }),
          ...(answer.hold === undefined ? {} : { hold: answer.hold }),
          ...(answer.sourceConfigured === undefined
            ? {}
            : { sourceConfigured: answer.sourceConfigured }),
          ...(answer.lastCheckedAt === undefined
            ? {}
            : { lastCheckedAt: answer.lastCheckedAt }),
          ...(input.now === undefined ? {} : { now: input.now }),
        };
  });
  return [interpretSurface({ subject: 'apps', readings: apps })];
}
