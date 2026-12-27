import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { presenceOf } from '../../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { PortSchema } from '../contract/primitives.ts';
import { routeUpstreamPort } from '../deployment/port-adoption.ts';
import {
  activePortQuarantines,
  type DeploymentReservationRegistry,
} from '../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import {
  placementsFromPassport,
  RELEASE_PASSPORT_FILE,
} from '../release/passport-read.ts';
import { effectiveNginxServers } from './nginx/nginx-effective-logging.ts';
import { inspectNginxProxyUpstream } from './nginx/nginx-upstreams.ts';
import { readNodeRouteRegistry } from './route/registry.ts';
import type { NodeRouteFragment } from './route/schema.ts';

const ReconcileRowSchema = z.strictObject({
  /** The project directory whose passport names the site; null for what only the node holds. */
  project: z.string().nullable(),
  domain: z.string().nullable(),
  environment: z.string().nullable(),
  target: z.string().nullable(),
  passport: PortSchema.nullable(),
  /** The route the node itself holds for the name (`runtime/routes.json`). */
  nodeRoute: z
    .strictObject({ deployment: z.string(), port: PortSchema.nullable() })
    .nullable(),
  /** The loopback ports nginx proxies the name to, as `nginx -T` serves it. */
  served: z.array(PortSchema),
  servedFiles: z.boolean(),
  /** Who in the node's registry holds the port the release would adopt or keep. */
  held: z.array(
    z.strictObject({
      port: PortSchema,
      kind: z.enum(['deployment', 'occupant', 'lease', 'quarantine']),
      holder: z.string(),
    }),
  ),
  release: z.strictObject({
    action: z.enum(['adopt', 'keep', 'held', 'issue', 'files', 'refuse', 'ambiguous']),
    port: PortSchema.nullable(),
    detail: z.string(),
  }),
  mismatches: z.array(z.string()),
});
type ReconcileRow = z.infer<typeof ReconcileRowSchema>;

export const NodePortReconcileSchema = z.strictObject({
  schema: z.literal('node-port-reconcile/v1'),
  range: z.strictObject({ from: PortSchema, to: PortSchema }),
  nginx: z.enum(['read', 'unavailable']),
  unreadable: z.array(z.strictObject({ file: z.string(), reason: z.string() })),
  rows: z.array(ReconcileRowSchema),
});
type NodePortReconcile = z.infer<typeof NodePortReconcileSchema>;

const deploymentName = (identity: ReleaseObservationIdentity) =>
  `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;

/**
 * Every passport under the given directories: the directory itself, or two levels below it. A
 * directory that cannot be listed is said, not passed over as one that holds nothing.
 */
async function passportFiles(
  roots: readonly string[],
  unreadable: NodePortReconcile['unreadable'],
): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (directory: string, depth: number): Promise<void> => {
    const file = path.join(directory, RELEASE_PASSPORT_FILE);
    if (await Bun.file(file).exists()) {
      found.add(file);
      return;
    }
    if (depth === 0) return;
    const entries = await presenceOf(() => readdir(directory, { withFileTypes: true }));
    if (entries.status === 'unavailable')
      unreadable.push({ file: directory, reason: String(entries.cause) });
    if (entries.status !== 'ok') return;
    for (const entry of entries.value)
      if (
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        entry.name !== 'node_modules'
      )
        await visit(path.join(directory, entry.name), depth - 1);
  };
  for (const root of roots) await visit(path.resolve(root), 2);
  return [...found].sort();
}

/** The loopback ports and file roots nginx answers each name with. */
function servedByNginx(
  text: string | null,
): Map<string, { ports: number[]; files: boolean }> {
  const served = new Map<string, { ports: number[]; files: boolean }>();
  if (text === null) return served;
  for (const server of effectiveNginxServers(text)) {
    const ports = server.upstreams.flatMap((proxy) => {
      const evidence = inspectNginxProxyUpstream(text, proxy);
      const port =
        evidence.status === 'resolved' ? routeUpstreamPort(evidence.upstream) : null;
      return port === null ? [] : [port];
    });
    for (const domain of server.domains) {
      const entry = served.get(domain) ?? { ports: [], files: false };
      entry.ports = [...new Set([...entry.ports, ...ports])].sort((a, b) => a - b);
      entry.files ||= server.served.length > 0;
      served.set(domain, entry);
    }
  }
  return served;
}

type Holder = ReconcileRow['held'][number];

/** Everyone in the registry who holds the port, except the deployment named as its own. */
function holdersOf(
  registry: DeploymentReservationRegistry,
  port: number,
  now: Date,
  except: ReleaseObservationIdentity | null = null,
): Holder[] {
  const held: Holder[] = [];
  for (const entry of registry.reservations)
    if (
      entry.port === port &&
      (except === null || canonicalJson(entry.identity) !== canonicalJson(except))
    )
      held.push({
        port,
        kind: 'deployment',
        holder: `${deploymentName(entry.identity)} (${entry.variable})`,
      });
  for (const entry of registry.occupants)
    if (entry.port === port) held.push({ port, kind: 'occupant', holder: entry.name });
  for (const entry of registry.runtimeLeases)
    if (entry.port === port)
      held.push({ port, kind: 'lease', holder: entry.definitionId });
  for (const entry of activePortQuarantines(registry, now.getTime()))
    if (entry.port === port)
      held.push({ port, kind: 'quarantine', holder: `until ${entry.until}` });
  return held;
}

type SiteFacts = Pick<
  ReconcileRow,
  'domain' | 'passport' | 'nodeRoute' | 'served' | 'servedFiles'
> & { routeIdentity: ReleaseObservationIdentity | null };

/**
 * What the first release of this site's deployment would do with its port, by the rule the release
 * itself follows (`deployment/port-adoption.ts`): the node's route and the passport are the ports it
 * adopts; nginx, which the release does not read, is where a running product is served today.
 */
function decide(
  site: SiteFacts,
  registry: DeploymentReservationRegistry,
  now: Date,
): Pick<ReconcileRow, 'held' | 'release' | 'mismatches'> {
  const mismatches: string[] = [];
  const range = `${registry.range.from}–${registry.range.to}`;
  const candidates = [
    ...new Set([
      ...(site.nodeRoute?.port ? [site.nodeRoute.port] : []),
      ...(site.passport ? [site.passport] : []),
    ]),
  ];
  if (site.served.length > 1)
    mismatches.push(
      `nginx proxies ${site.domain} to several ports (${site.served.join(', ')})`,
    );
  for (const port of candidates)
    if (site.served.length > 0 && !site.served.includes(port))
      mismatches.push(
        `${port} is declared, and nginx proxies ${site.domain} to ${site.served.join(', ')}`,
      );
  if (candidates.length > 1) {
    mismatches.push('the passport and the node route name different ports');
    return {
      held: [],
      release: {
        action: 'ambiguous',
        port: null,
        detail: `refused: ${candidates.join(' and ')}`,
      },
      mismatches,
    };
  }
  const port = candidates[0];
  if (port === undefined) {
    if (site.served.length === 0)
      return {
        held: [],
        release: site.servedFiles
          ? {
              action: 'files',
              port: null,
              detail: 'nginx serves files: a static target is issued no port',
            }
          : { action: 'issue', port: null, detail: `a new port from ${range}` },
        mismatches,
      };
    mismatches.push(
      `nginx serves ${site.domain} on ${site.served.join(', ')}, and neither the passport nor a node route names it: the first release would issue a new port from ${range} and move the product. Add "port": ${site.served[0]} to the site`,
    );
    return {
      held: [],
      release: { action: 'issue', port: null, detail: `a new port from ${range}` },
      mismatches,
    };
  }
  const held = holdersOf(registry, port, now);
  const foreign = holdersOf(registry, port, now, site.routeIdentity);
  if (held.length === 0)
    return {
      held,
      release: { action: 'adopt', port, detail: 'free: reserved on the first release' },
      mismatches,
    };
  if (foreign.length === 0)
    return {
      held,
      release: { action: 'keep', port, detail: 'reserved to this deployment' },
      mismatches,
    };
  if (foreign.every((entry) => entry.kind === 'deployment')) {
    mismatches.push(
      `${port} is held by ${foreign.map((entry) => entry.holder).join(', ')}`,
    );
    return {
      held,
      release: {
        action: 'held',
        port,
        detail: 'kept if that is this deployment, refused by name otherwise',
      },
      mismatches,
    };
  }
  mismatches.push(
    `${port} is held by ${foreign.map((entry) => `${entry.kind} ${entry.holder}`).join(', ')}`,
  );
  return {
    held,
    release: { action: 'refuse', port, detail: 'refused by the holder’s name' },
    mismatches,
  };
}

/**
 * Passport, registry, the node's route and nginx for every site of the given projects and every
 * port the node holds, with what the next release would do: read only, to run before a rollout.
 */
export async function reconcileNodePorts(input: {
  stateRoot: string;
  projects: readonly string[];
  nginxText: string | null;
  now?: () => Date;
}): Promise<NodePortReconcile> {
  const now = (input.now ?? (() => new Date()))();
  const registry = await readDeploymentReservations(input.stateRoot);
  const routes = (await readNodeRouteRegistry(input.stateRoot)).routes;
  const served = servedByNginx(input.nginxText);
  const rows: ReconcileRow[] = [];
  const unreadable: NodePortReconcile['unreadable'] = [];
  const seenRoutes = new Set<NodeRouteFragment>();
  for (const file of await passportFiles(input.projects, unreadable)) {
    let placements: ReturnType<typeof placementsFromPassport>;
    try {
      placements = placementsFromPassport(JSON.parse(await readFile(file, 'utf8')), file);
    } catch (error) {
      // tolerates: an unreadable passport is a row of the answer, not the end of it.
      unreadable.push({
        file,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    for (const placement of placements) {
      const route = routes.find((entry) => entry.domains.includes(placement.domain));
      if (route) seenRoutes.add(route);
      const nginx = served.get(placement.domain) ?? { ports: [], files: false };
      const site: SiteFacts = {
        domain: placement.domain,
        passport: placement.servedPort,
        nodeRoute: route
          ? {
              deployment: deploymentName(route.identity),
              port: routeUpstreamPort(route.upstream),
            }
          : null,
        served: nginx.ports,
        servedFiles: nginx.files,
        routeIdentity: route?.identity ?? null,
      };
      const { routeIdentity: _owner, ...facts } = site;
      rows.push({
        project: path.dirname(file),
        environment: placement.environment,
        target: placement.target,
        ...facts,
        ...decide(site, registry, now),
      });
    }
  }
  for (const route of routes.filter((entry) => !seenRoutes.has(entry))) {
    const port = routeUpstreamPort(route.upstream);
    rows.push({
      project: null,
      domain: route.domains.join(' '),
      environment: route.identity.environment,
      target: null,
      passport: null,
      nodeRoute: { deployment: deploymentName(route.identity), port },
      served: route.domains.flatMap((domain) => served.get(domain)?.ports ?? []),
      servedFiles: false,
      held: port === null ? [] : holdersOf(registry, port, now),
      release: {
        action: port === null ? 'files' : 'keep',
        port,
        detail: 'a node route no scanned passport names',
      },
      mismatches: [],
    });
  }
  const listed = new Set(
    rows.flatMap((row) => row.held.map((entry) => canonicalJson(entry))),
  );
  for (const reservation of registry.reservations) {
    const holder = holdersOf(registry, reservation.port, now).filter(
      (entry) => entry.kind === 'deployment',
    );
    if (holder.every((entry) => listed.has(canonicalJson(entry)))) continue;
    rows.push({
      project: null,
      domain: null,
      environment: reservation.identity.environment,
      target: null,
      passport: null,
      nodeRoute: null,
      served: [],
      servedFiles: false,
      held: holder,
      release: {
        action: 'keep',
        port: reservation.port,
        detail: `${deploymentName(reservation.identity)} (${reservation.variable}) keeps it`,
      },
      mismatches: [],
    });
  }
  return NodePortReconcileSchema.parse({
    schema: 'node-port-reconcile/v1',
    range: registry.range,
    nginx: input.nginxText === null ? 'unavailable' : 'read',
    unreadable,
    rows,
  });
}

const cell = (value: number | string | null | undefined) =>
  value === null || value === undefined || value === '' ? '—' : String(value);

/** One line per site: passport / registry / node route / nginx → what the release does, then why. */
export function describeNodePortReconcile(answer: NodePortReconcile): string {
  const lines = [
    `ports ${answer.range.from}-${answer.range.to} · nginx ${answer.nginx} · passport / registry / node route / nginx → release`,
  ];
  let project: string | null | undefined;
  for (const row of answer.rows) {
    if (row.project !== project) {
      project = row.project;
      lines.push(project ?? '(held by the node, named by no scanned passport)');
    }
    const registry = row.held.map((entry) => `${entry.port} ${entry.holder}`).join(', ');
    const nginx =
      row.served.length > 0 ? row.served.join(',') : row.servedFiles ? 'files' : null;
    lines.push(
      `${row.mismatches.length > 0 ? '!' : ' '} ${cell(row.domain)} [${cell(row.environment)}${row.target ? ` ${row.target}` : ''}]  ${cell(row.passport)} / ${cell(registry)} / ${cell(row.nodeRoute?.port)} / ${cell(nginx)} → ${row.release.action}${row.release.port ? ` ${row.release.port}` : ''} (${row.release.detail})`,
    );
    for (const mismatch of row.mismatches) lines.push(`    ${mismatch}`);
  }
  for (const entry of answer.unreadable)
    lines.push(`! unreadable ${entry.file}: ${entry.reason}`);
  const flagged = answer.rows.filter((row) => row.mismatches.length > 0).length;
  lines.push(
    `${answer.rows.length} rows · ${flagged} with a discrepancy · ${answer.unreadable.length} unreadable passports`,
  );
  return lines.join('\n');
}
