import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  readControlGroupListeningPorts,
  readProcessTreeListeningPortsDarwin,
} from '../dev-stand/listening-ports.ts';
import type { HostAppRow } from '../host-apps/contract.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import {
  nginxDescendants,
  parseEffectiveNginxConfig,
} from '../node/nginx/nginx-grammar.ts';
import { inspectNginxProxyUpstream } from '../node/nginx/nginx-upstreams.ts';
import type { AppsRowOrigin } from './console-nodes.ts';
import type { AppsNodeActivity, AppsRowNodeFact } from './console-telemetry.ts';

const DEFAULT_NGINX_FRAGMENT_DIRS = ['/etc/nginx/sites-enabled'];
const MAX_NGINX_FRAGMENT_FILES = 256;
const MAX_NGINX_FRAGMENT_BYTES = 512 * 1024;
const PUBLIC_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isPublicDomainName(candidate: string): boolean {
  const trimmed = candidate.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return false;
  if (IPV4_LITERAL_PATTERN.test(trimmed)) return false;
  return PUBLIC_DOMAIN_PATTERN.test(trimmed);
}

function extractPortFromProxyTarget(text: string, rawTarget: string): number | null {
  const evidence = inspectNginxProxyUpstream(text, rawTarget);
  if (evidence.status !== 'resolved') return null;
  const parsed = URL.parse(evidence.upstream);
  if (!parsed?.port) return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const port = Number(parsed.port);
  return Number.isSafeInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

/**
 * Parse nginx server blocks into a map of loopback backend TCP port -> sorted unique domains.
 * Pure parser suitable for both live fragment directories and unit tests.
 */
export function parseNginxPortDomains(
  configs: readonly string[],
): Map<number, readonly string[]> {
  const byPort = new Map<number, Set<string>>();
  for (const text of configs) {
    let directives: ReturnType<typeof parseEffectiveNginxConfig>['directives'];
    try {
      directives = parseEffectiveNginxConfig(text).directives;
    } catch {
      // tolerates: malformed nginx fragment file is skipped rather than failing domain discovery.
      continue;
    }
    for (const server of nginxDescendants(directives, 'server')) {
      const children = server.children ?? [];
      const names = nginxDescendants(children, 'server_name')
        .flatMap((directive) => directive.args)
        .filter(isPublicDomainName)
        .map((name) => name.trim().toLowerCase());
      if (names.length === 0) continue;
      for (const proxyPass of nginxDescendants(children, 'proxy_pass')) {
        const raw = proxyPass.args[0];
        if (!raw) continue;
        const port = extractPortFromProxyTarget(text, raw);
        if (port === null) continue;
        let domains = byPort.get(port);
        if (!domains) {
          domains = new Set<string>();
          byPort.set(port, domains);
        }
        for (const name of names) domains.add(name);
      }
    }
  }
  const result = new Map<number, readonly string[]>();
  for (const [port, names] of byPort) {
    result.set(port, [...names].sort());
  }
  return result;
}

async function resolveNginxFragmentDirectories(): Promise<string[]> {
  const dirs = new Set<string>();
  try {
    const profileFile = await resolveHostAppsProfileFile({
      profileFile: hostAppsPlatformPaths({}).profileFile,
    });
    const profile = await readHostAppsProfile({ profileFile });
    for (const dir of profile.inventory?.fragmentDirectories ?? []) dirs.add(dir);
    if (profile.routes?.includeRoot) dirs.add(profile.routes.includeRoot);
  } catch {
    // tolerates: absent profile falls back to the standard Linux nginx sites-enabled directory.
  }
  if (dirs.size === 0 && process.platform === 'linux') {
    for (const fallback of DEFAULT_NGINX_FRAGMENT_DIRS) dirs.add(fallback);
  }
  return [...dirs];
}

async function readNginxFragmentTexts(directories: readonly string[]): Promise<string[]> {
  const texts: string[] = [];
  for (const dir of directories) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      // tolerates: missing or restricted nginx directory yields no local nginx fragments.
      continue;
    }
    for (const name of names) {
      if (texts.length >= MAX_NGINX_FRAGMENT_FILES) return texts;
      if (name.startsWith('.')) continue;
      const filePath = path.join(dir, name);
      try {
        const info = await stat(filePath);
        if (!info.isFile() || info.size > MAX_NGINX_FRAGMENT_BYTES) continue;
        texts.push(await readFile(filePath, 'utf8'));
      } catch {
        // tolerates: unreadable or dangling nginx symlink is skipped cleanly.
      }
    }
  }
  return texts;
}

async function readLinuxPidCgroup(pid: number): Promise<string | null> {
  try {
    const content = await readFile(`/proc/${pid}/cgroup`, 'utf8');
    for (const line of content.split('\n')) {
      const idx = line.indexOf('::');
      if (idx >= 0) {
        const cgroupPath = line
          .slice(idx + 2)
          .trim()
          .replace(/^\/+/, '');
        if (cgroupPath) return cgroupPath;
      }
    }
    return null;
  } catch {
    // tolerates: exited or restricted process cannot expose /proc/<pid>/cgroup.
    return null;
  }
}

async function readPortsForLocalRow(
  row: HostAppRow,
  fact: AppsRowNodeFact | undefined,
  platform: NodeJS.Platform,
): Promise<readonly number[]> {
  const ports = new Set<number>(fact?.ports ?? []);
  if (row.pid === null) return [...ports];
  try {
    if (platform === 'linux') {
      const cgroup = await readLinuxPidCgroup(row.pid);
      if (cgroup) {
        for (const port of (await readControlGroupListeningPorts(cgroup)) ?? [])
          ports.add(port);
      }
    } else if (platform === 'darwin') {
      for (const port of (await readProcessTreeListeningPortsDarwin(row.pid)) ?? []) {
        ports.add(port);
      }
    }
  } catch {
    // tolerates: live listening-port probe failure falls back to snapshot-declared ports.
  }
  return [...ports];
}

/** Resolve local row -> domain mappings by matching live listening ports against local nginx fragments. */
export async function resolveLocalRowDomains(
  rows: readonly HostAppRow[],
  activity?: AppsNodeActivity,
  deps: {
    readonly nginxDirectories?: readonly string[];
    readonly readRowPorts?: (
      row: HostAppRow,
      fact?: AppsRowNodeFact,
    ) => Promise<readonly number[]>;
  } = {},
): Promise<ReadonlyMap<string, readonly string[]>> {
  const dirs = deps.nginxDirectories ?? (await resolveNginxFragmentDirectories());
  if (dirs.length === 0) return new Map();
  const texts = await readNginxFragmentTexts(dirs);
  const byPort = parseNginxPortDomains(texts);
  if (byPort.size === 0) return new Map();

  const resolved = new Map<string, readonly string[]>();
  const readPorts =
    deps.readRowPorts ??
    ((row: HostAppRow, fact?: AppsRowNodeFact) =>
      readPortsForLocalRow(row, fact, process.platform));

  await Promise.all(
    rows.map(async (row) => {
      const fact = activity?.appFacts.get(row.selector);
      const ports = await readPorts(row, fact);
      if (ports.length === 0) return;
      const domains = new Set<string>();
      for (const port of ports) {
        for (const domain of byPort.get(port) ?? []) domains.add(domain);
      }
      if (domains.size > 0) resolved.set(row.selector, [...domains].sort());
    }),
  );
  return resolved;
}

/** Collect all honest domains for a single process from snapshot routes, traffic switch, and local nginx match. */
export function collectRowDomains(
  row: HostAppRow,
  fact?: AppsRowNodeFact,
  resolvedDomains?: ReadonlyMap<string, readonly string[]>,
): string[] {
  const domains = new Set<string>();
  for (const route of fact?.routes ?? []) {
    if (isPublicDomainName(route)) domains.add(route);
  }
  if (row.traffic?.via === 'switch') {
    for (const route of row.traffic.routes) {
      if (isPublicDomainName(route.route)) domains.add(route.route);
    }
  }
  for (const domain of resolvedDomains?.get(row.selector) ?? []) {
    if (isPublicDomainName(domain)) domains.add(domain);
  }
  return [...domains].sort();
}

/** Aggregate deduplicated sorted domains across all rows of an application group. */
export function collectGroupDomains(
  rows: readonly HostAppRow[],
  activity?: AppsNodeActivity,
  resolvedDomains?: ReadonlyMap<string, readonly string[]>,
  rowOrigins?: readonly (AppsRowOrigin | undefined)[],
): string[] {
  const domains = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const isRemote = rowOrigins?.[index]?.isRemote === true;
    const fact = isRemote ? undefined : activity?.appFacts.get(row.selector);
    const localDomains = isRemote ? undefined : resolvedDomains;
    for (const domain of collectRowDomains(row, fact, localDomains)) {
      domains.add(domain);
    }
  }
  return [...domains].sort();
}
