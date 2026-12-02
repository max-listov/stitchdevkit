import { z } from 'zod';
import {
  type FleetNode,
  type Line,
  type ReadCommand,
  readOnNode,
} from './status-line.ts';

/**
 * Which generation each node actually serves, as opposed to which one it sees.
 *
 * The channel lines answer «what does this node find in the origin», and that is
 * not the same question as «what does this node run»: the origin says 0.93.0
 * while `/usr/local/bin/apps` may still resolve into the generation before it.
 * Nothing measured the second question, and the cost was paid immediately —
 * 0.93.0 shipped without its owner readers, `current` stayed on 0.92.0 for
 * forty-four hours, and the nine-line status said `0 bad, 0 unknown, 9 ok` the
 * whole time. The drift was found by reading `ls -l` by hand.
 *
 * Compared against the PUBLISHED channel version rather than against
 * `package.json`: between releases the working tree is deliberately ahead of the
 * fleet, and a line that reddened on every bump would be red for most of the
 * life of the repository — the permanent red this command exists not to show.
 */
const SURFACE_ROOT = '/usr/local/lib/stitchdevkit';
const OWNER_PROFILE = '/etc/stitchdevkit/release-owner.json';

/**
 * Six answers in one hop, because a hop is the expensive part.
 *
 * `readlink` and not the newest version directory: `current` is what the
 * commands in `/usr/local/bin` resolve through, and a directory name is only a
 * guess at what runs. The owner profile is asked about by existence alone — it
 * holds the signing key path, and a status line has no business reading it.
 *
 * Each link is read twice, plainly and with `-e`, because those are two
 * different facts and the first one alone reads green on a broken surface:
 * `readlink` prints the target of a DANGLING link just as happily as a live one,
 * so a `current` pointing at a generation somebody deleted would have answered
 * with a version number while every command resolving through it was broken.
 * `-e` refuses unless every component exists, so the two together say both what
 * the link claims and whether it lands anywhere.
 */
const NODE_QUESTION = [
  `echo "apps=$(readlink ${SURFACE_ROOT}/apps/current 2>/dev/null)"`,
  `echo "appsPresent=$(readlink -e ${SURFACE_ROOT}/apps/current 2>/dev/null)"`,
  `echo "readers=$(readlink ${SURFACE_ROOT}/release-observation/current 2>/dev/null)"`,
  `echo "readersPresent=$(readlink -e ${SURFACE_ROOT}/release-observation/current 2>/dev/null)"`,
  `echo "claim=$(cat ${SURFACE_ROOT}/release-observation/current/installation.json 2>/dev/null)"`,
  `if [ -f ${OWNER_PROFILE} ]; then echo owner=yes; else echo owner=no; fi`,
].join('\n');

const ClaimSchema = z.object({ version: z.string().min(1) });

export type SurfaceReading = {
  readonly label: string;
  /** The version `current` resolves to; `null` when there is no surface at all. */
  readonly installed: string | null;
  /**
   * What this node must carry: a version, or `null` for «nothing belongs here».
   * Ignored when `unreadable` is set.
   */
  readonly expected: string | null;
  /** What the installed set says about itself, when it says anything. */
  readonly claimed?: string | null;
  /** Whether the link this reading came from lands on something that exists. */
  readonly present?: boolean;
  /** Why this node could not be asked. Set means the reading is `unknown`. */
  readonly unreadable?: string;
};

/**
 * A reading that is not `ok`, said in the words a person would act on.
 *
 * Each fault carries its own expectation rather than leaving one to be appended
 * to the row: within a single surface two nodes can owe different things — the
 * owner owes the published version and everyone else owes an empty directory —
 * and one trailing «expected 0.93.0» would be false for half of them.
 */
function fault(reading: SurfaceReading): string | null {
  const { label, installed, expected, claimed } = reading;
  if (installed !== null && reading.present === false) {
    return `${label} resolves to ${installed}, and nothing is there`;
  }
  if (claimed !== undefined && claimed !== null && claimed !== installed) {
    return `${label} resolves to ${installed ?? 'nothing'} and the set there calls itself ${claimed}`;
  }
  if (installed === expected) return null;
  if (expected === null) {
    return `${label} carries ${installed} it cannot serve: no owner profile on that node`;
  }
  if (installed === null) return `${label} has none, expected ${expected}`;
  return `${label} ${installed}, expected ${expected}`;
}

/**
 * One row per surface, naming the node that disagrees.
 *
 * Named rather than counted, and in one line rather than one line per node: the
 * normal answer is a single version shared by every node, and three rows to say
 * that spends a third of the screen on unanimity. The moment they disagree the
 * detail stops being short and names each one, which is the only case where the
 * extra rows would have carried anything.
 */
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

/** What one node answered, before it is judged against anything. */
export function interpretNodeAnswer(out: string): {
  apps: string | null;
  appsPresent: boolean;
  readers: string | null;
  readersPresent: boolean;
  claim: string | null;
  owner: boolean | null;
} {
  const fields = new Map<string, string>();
  for (const line of out.split('\n')) {
    const split = line.indexOf('=');
    if (split > 0) fields.set(line.slice(0, split), line.slice(split + 1).trim());
  }
  const generation = (value: string | undefined) => {
    const target = value ?? '';
    return target === '' ? null : (target.split('/').pop() ?? null);
  };
  const owner = fields.get('owner');
  let claim: string | null = null;
  const raw = fields.get('claim') ?? '';
  if (raw !== '') {
    try {
      claim = ClaimSchema.parse(JSON.parse(raw)).version;
    } catch {
      claim = null;
    }
  }
  return {
    apps: generation(fields.get('apps')),
    appsPresent: (fields.get('appsPresent') ?? '') !== '',
    readers: generation(fields.get('readers')),
    readersPresent: (fields.get('readersPresent') ?? '') !== '',
    claim,
    owner: owner === 'yes' ? true : owner === 'no' ? false : null,
  };
}

/**
 * Ask every node what it serves, in parallel, and turn it into two rows.
 *
 * The owner readers are judged by a rule the node itself carries rather than by
 * a list of which machine is the publisher: the three commands read the owner
 * profile and cannot work without it, so a node holding that profile owes them
 * at the published version and a node without it owes their absence. Observed on
 * a non-publisher production host: a 1.1 GB reader surface from 0.18.11, three
 * names in `/usr/local/bin`, and a raw stack trace when called — a command a
 * node publishes must either work or not exist.
 */
export async function readSurfaces(
  run: ReadCommand,
  input: { published: string | null; nodes: readonly FleetNode[] },
): Promise<Line[]> {
  /*
   * Asked only when there is something to compare against. A hop taken to fill
   * a row that is already `unknown` costs the fleet a connection and answers
   * nothing.
   */
  if (input.published === null) {
    const detail = 'published version unreadable';
    return [
      { subject: 'apps', state: 'unknown', detail },
      { subject: 'readers', state: 'unknown', detail },
    ];
  }
  const answers = await Promise.all(
    input.nodes.map(async (node) => {
      const read = await readOnNode(run, node, NODE_QUESTION);
      return { node, read };
    }),
  );
  const apps: SurfaceReading[] = [];
  const readers: SurfaceReading[] = [];
  for (const { node, read } of answers) {
    const label = node.label;
    const answer = read.code === 0 ? interpretNodeAnswer(read.out) : null;
    if (answer === null || answer.owner === null) {
      const unreadable = 'node did not answer';
      apps.push({ label, installed: null, expected: null, unreadable });
      readers.push({ label, installed: null, expected: null, unreadable });
      continue;
    }
    apps.push({
      label,
      installed: answer.apps,
      expected: input.published,
      present: answer.appsPresent,
    });
    readers.push({
      label,
      installed: answer.readers,
      expected: answer.owner ? input.published : null,
      claimed: answer.claim,
      present: answer.readersPresent,
    });
  }
  return [
    interpretSurface({ subject: 'apps', readings: apps }),
    interpretSurface({ subject: 'readers', readings: readers }),
  ];
}
