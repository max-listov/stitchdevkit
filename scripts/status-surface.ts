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

/**
 * `readlink` and not the newest version directory: `current` is what the commands in
 * `/usr/local/bin` resolve through, and a directory name is only a guess at what runs.
 *
 * The link is read twice, plainly and with `-e`, because those are two different facts and the
 * first one alone reads green on a broken surface: `readlink` prints the target of a DANGLING
 * link just as happily as a live one. `-e` refuses unless every component exists, so the two
 * together say both what the link claims and whether it lands anywhere. The last line tells an
 * answer from a hop that printed nothing.
 */
const NODE_QUESTION = [
  `echo "apps=$(readlink ${SURFACE_ROOT}/apps/current 2>/dev/null)"`,
  `echo "appsPresent=$(readlink -e ${SURFACE_ROOT}/apps/current 2>/dev/null)"`,
  'echo answered=yes',
].join('\n');

export type SurfaceReading = {
  readonly label: string;
  /** The version `current` resolves to; `null` when there is no surface at all. */
  readonly installed: string | null;
  /** The published version this node must carry. Ignored when `unreadable` is set. */
  readonly expected: string | null;
  /** Whether the link lands on something that exists. */
  readonly present?: boolean;
  /** Why this node could not be asked. */
  readonly unreadable?: string;
};

function fault(reading: SurfaceReading): string | null {
  const { label, installed, expected } = reading;
  if (installed !== null && reading.present === false) {
    return `${label} resolves to ${installed}, and nothing is there`;
  }
  if (installed === expected) return null;
  if (installed === null) return `${label} has none, expected ${expected}`;
  return `${label} ${installed}, expected ${expected}`;
}

/** One line for one surface across the nodes asked: a node that lags is bad, a silent one unknown. */
export function interpretSurface(input: {
  subject: string;
  readings: readonly SurfaceReading[];
}): Line {
  const { subject, readings } = input;
  if (readings.length === 0) {
    return { subject, state: 'unknown', detail: 'no node to ask' };
  }
  const unreadable = readings.filter((reading) => reading.unreadable !== undefined);
  const faults = readings
    .filter((reading) => reading.unreadable === undefined)
    .map((reading) => ({ reading, fault: fault(reading) }))
    .filter((entry): entry is { reading: SurfaceReading; fault: string } =>
      Boolean(entry.fault),
    );
  const said = [
    ...faults.map((entry) => entry.fault),
    ...unreadable.map((reading) => `${reading.label}: ${reading.unreadable}`),
  ];
  if (faults.length > 0) return { subject, state: 'bad', detail: said.join('; ') };
  if (unreadable.length > 0)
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

export function interpretNodeAnswer(out: string): {
  apps: string | null;
  appsPresent: boolean;
  answered: boolean;
} {
  const fields = new Map<string, string>();
  for (const line of out.split('\n')) {
    const split = line.indexOf('=');
    if (split > 0) fields.set(line.slice(0, split), line.slice(split + 1).trim());
  }
  const target = fields.get('apps') ?? '';
  return {
    apps: target === '' ? null : (target.split('/').pop() ?? null),
    appsPresent: (fields.get('appsPresent') ?? '') !== '',
    answered: fields.get('answered') === 'yes',
  };
}

/** The installed surface of every node asked, against the published version. */
export async function readSurfaces(
  run: ReadCommand,
  input: { published: string | null; nodes: readonly FleetNode[] },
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
        };
  });
  return [interpretSurface({ subject: 'apps', readings: apps })];
}
