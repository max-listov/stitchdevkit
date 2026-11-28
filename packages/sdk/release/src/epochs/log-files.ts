import path from 'node:path';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalJson } from '../../../src/index.ts';
import type { OwnedLogSource } from '../contract/owned-log.ts';
import type { NodeRouteLoggingOwnership } from '../contract/route-logging.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
} from '../node/logs/log-generation-storage.ts';
import {
  type NodeRouteDomainPolicy,
  routeLoggingIdentity,
} from '../node/route/domain-policy.ts';
import { routeLogSources } from '../node/route/route-logging.ts';
import type {
  BlockedLogFile,
  ExtraLogDeclaration,
  LogFile,
  LogFileAction,
  LogFileKind,
  LogInventory,
  LogRefusalReason,
} from './baseline-contract.ts';
import { epochStoreRoot } from './baseline-store.ts';
import {
  inspectLogFile,
  isBelowAnyRoot,
  isCanonicalAbsolute,
  isCommitGeneration,
  isPm2Rotation,
  isSuffixRotation,
  type LogFileFacts,
  type LogScope,
  neverTouchReason,
  rotationCandidates,
  scopeBelow,
  scopeNginxExtra,
} from './log-file-safety.ts';
import type { Pm2Read } from './resources.ts';
import type { EpochSubject } from './subject.ts';
import type { EpochSourceKind } from './window-contract.ts';

const EXTRA_KINDS: Record<ExtraLogDeclaration['kind'], LogFileKind> = {
  app: 'extra-app',
  'nginx-access': 'extra-nginx-access',
  'nginx-error': 'extra-nginx-error',
};

/** A route log source of this project whose rotations the node's ledger records exactly. */
export interface OwnedRouteLog {
  routeId: string;
  source: OwnedLogSource;
  /** The node state root the ledger lives under. */
  stateRoot: string;
}

export interface LogInventoryInput {
  subject: Pick<EpochSubject, 'runtimeRoot' | 'pm2Targets' | 'systemdTargets' | 'routes'>;
  /** Called on every collection, so a reset sees the rows as they are under its locks. */
  readPm2: () => Promise<Pm2Read>;
  routeLogs: readonly OwnedRouteLog[];
  extraLogs: readonly ExtraLogDeclaration[];
  /** Exact files only the node knows are not the project's, such as the shared security log. */
  protectedPaths?: readonly string[];
}

/** The project-scoped access and error sources of every route that declares node-owned logging. */
export function nodeOwnedRouteLogs(input: {
  subject: Pick<EpochSubject, 'identity' | 'routes'>;
  ownership: NodeRouteLoggingOwnership & {
    domainPolicies?: readonly NodeRouteDomainPolicy[];
  };
  nodeStateRoot: string;
}): OwnedRouteLog[] {
  const { domainPolicies, ...ownership } = input.ownership;
  const sources = new Map<string, OwnedRouteLog>();
  for (const route of input.subject.routes) {
    if (route.logging === null) continue;
    const routeId = routeLoggingIdentity({
      identity: input.subject.identity,
      routeId: route.id,
      domains: route.domains,
      domainPolicies,
    });
    for (const source of routeLogSources({
      identity: input.subject.identity,
      routeId,
      policy: route.logging,
      ownership,
    }).filter(
      (source) =>
        source.scope === 'project' && source.resetCapability === 'preserve-inode',
    )) {
      const recorded = sources.get(source.sourceId);
      const value = { routeId, source, stateRoot: input.nodeStateRoot };
      if (recorded && canonicalJson(recorded) !== canonicalJson(value))
        throw new Error('epoch-route-source-identity-conflict');
      sources.set(source.sourceId, value);
    }
  }
  return [...sources.values()];
}

const Pm2PathSchema = AbsolutePathSchema;

/** The three files PM2 writes for a process, from the row PM2 itself reports. */
function pm2LogPaths(row: {
  pm2_env: { pm_out_log_path?: string; pm_err_log_path?: string; pm_log_path?: unknown };
}) {
  const combined = Pm2PathSchema.safeParse(row.pm2_env.pm_log_path);
  return {
    out: row.pm2_env.pm_out_log_path,
    error: row.pm2_env.pm_err_log_path,
    combined: combined.success ? combined.data : undefined,
  };
}

/** The list under construction, and the one door every file enters through. */
class InventoryBuilder {
  readonly sources = new Map<string, EpochSourceKind>();
  readonly files = new Map<string, LogFile>();
  readonly blocked: BlockedLogFile[] = [];
  readonly unavailable: LogInventory['unavailable'] = [];
  readonly #protectedPaths: ReadonlySet<string>;
  readonly #epochStore: string;

  constructor(runtimeRoot: string, protectedPaths: readonly string[]) {
    this.#protectedPaths = new Set(protectedPaths);
    this.#epochStore = epochStoreRoot(runtimeRoot);
  }

  /** A source is declared before any of its files is looked at, so that one with none is still named. */
  declare(origin: string, kind: EpochSourceKind): void {
    if (this.sources.get(origin) !== undefined && this.sources.get(origin) !== kind)
      throw new Error(`epoch-source-kind-conflict: ${origin} feeds two source kinds`);
    this.sources.set(origin, kind);
  }

  #refuse(file: string, origin: string, reason: LogRefusalReason): null {
    this.blocked.push({ path: file, origin, reason });
    return null;
  }

  /**
   * One file through every guard, in order: canonical path, the never-touch list and the
   * epoch store, the scope its source may lie in (the allow-list), then the filesystem
   * facts. Its facts when it is listable, `null` once it is blocked or absent.
   */
  async admit(
    file: string,
    origin: string,
    scope: LogScope,
  ): Promise<LogFileFacts | null> {
    if (!isCanonicalAbsolute(file))
      return this.#refuse(file, origin, 'path-not-canonical');
    if (
      neverTouchReason(file, this.#protectedPaths) ||
      isBelowAnyRoot(file, [this.#epochStore])
    )
      return this.#refuse(file, origin, 'never-touch');
    const outside = scope(file);
    if (outside) return this.#refuse(file, origin, outside);
    const inspection = await inspectLogFile(file);
    if (inspection.status === 'refused')
      return this.#refuse(file, origin, inspection.reason);
    if (inspection.status === 'absent') {
      this.unavailable.push({ origin, reason: `file-absent: ${file}` });
      return null;
    }
    return inspection.facts;
  }

  async add(
    file: string,
    kind: LogFileKind,
    action: LogFileAction,
    origin: string,
    scope: LogScope,
  ): Promise<LogFile | null> {
    if (this.files.has(file)) return null;
    const facts = await this.admit(file, origin, scope);
    if (!facts) return null;
    const entry: LogFile = { ...facts, kind, action, origin };
    this.files.set(file, entry);
    return entry;
  }

  /** Rotations of `active`: removable only when the same user owns them, readable otherwise. */
  async addRotations(
    active: LogFile | null,
    activePath: string,
    kind: LogFileKind,
    origin: string,
    rules: Parameters<typeof rotationCandidates>[1],
    scope: LogScope,
  ): Promise<void> {
    for (const candidate of await rotationCandidates(activePath, rules)) {
      if (this.files.has(candidate)) continue;
      const facts = await this.admit(candidate, origin, scope);
      if (!facts) continue;
      const action = active && facts.uid === active.uid ? 'remove' : 'read-only';
      this.files.set(candidate, { ...facts, kind, action, origin });
    }
  }

  /**
   * Every file of a per-commit log: each is the whole log of one release's process, so a reset
   * removes it. A family with no file yet is a source with none, named as such.
   */
  async addCommitGenerations(
    template: string,
    origin: string,
    scope: LogScope,
  ): Promise<void> {
    const matches = await rotationCandidates(template, [isCommitGeneration]);
    if (matches.length === 0)
      this.unavailable.push({
        origin,
        reason: `no-commit-generation: ${path.basename(template)}`,
      });
    for (const file of matches)
      await this.add(file, 'extra-commit-generation', 'remove', origin, scope);
  }

  inventory(): LogInventory {
    return {
      sources: [...this.sources].map(([origin, kind]) => ({ origin, kind })),
      files: [...this.files.values()].sort((left, right) =>
        left.path.localeCompare(right.path),
      ),
      blocked: this.blocked,
      unavailable: this.unavailable,
    };
  }
}

/** PM2 files and their rotations, from the rows PM2 reports; each must lie in the deployment's state tree. */
async function collectPm2(
  builder: InventoryBuilder,
  input: LogInventoryInput,
  stateScope: LogScope,
): Promise<void> {
  const pm2 = await input.readPm2();
  for (const target of input.subject.pm2Targets) {
    const origin = target.processName;
    builder.declare(origin, 'app');
    if (pm2.status !== 'ok') {
      builder.unavailable.push({ origin, reason: `pm2-${pm2.reason}` });
      continue;
    }
    const row = pm2.processes.find((candidate) => candidate.name === origin);
    if (!row) {
      builder.unavailable.push({ origin, reason: 'pm2-process-missing' });
      continue;
    }
    const paths = pm2LogPaths(row);
    const planned: [LogFileKind, string | undefined][] = [
      ['pm2-out', paths.out],
      ['pm2-error', paths.error],
      ['pm2-combined', paths.combined],
    ];
    for (const [kind, file] of planned) {
      if (file === undefined) {
        builder.unavailable.push({ origin, reason: `${kind}-path-not-reported` });
        continue;
      }
      const active = await builder.add(file, kind, 'truncate', origin, stateScope);
      await builder.addRotations(
        active,
        file,
        'pm2-rotation',
        origin,
        [isPm2Rotation],
        stateScope,
      );
    }
  }
}

/** Route generations come from the ledger the node's writer keeps, never from a directory. */
async function collectRouteLog(
  builder: InventoryBuilder,
  route: OwnedRouteLog,
): Promise<void> {
  const { source } = route;
  const origin = `${route.routeId}:${source.kind}`;
  builder.declare(origin, source.kind === 'error' ? 'nginx-error' : 'nginx-access');
  const scope = scopeBelow(path.dirname(source.file));
  const state = await readOwnedLogState(
    ownedLogStateFile(route.stateRoot, source.sourceId),
  );
  if (!state) {
    builder.unavailable.push({ origin, reason: 'route-ledger-uninitialized' });
    return;
  }
  if (state.pending) {
    builder.unavailable.push({ origin, reason: 'route-ledger-pending' });
    return;
  }
  if (state.writerRevision !== source.writerId) {
    builder.blocked.push({ path: source.file, origin, reason: 'ledger-drift' });
    return;
  }
  for (const generation of state.generations) {
    const facts = await builder.admit(generation.file, origin, scope);
    if (!facts) continue;
    const recorded =
      facts.dev === generation.device &&
      facts.ino === generation.inode &&
      facts.uid === source.uid &&
      facts.gid === source.gid &&
      facts.mode === source.mode;
    if (!recorded) {
      builder.blocked.push({ path: generation.file, origin, reason: 'ledger-drift' });
      continue;
    }
    const active = !generation.sealed && generation.file === source.file;
    builder.files.set(generation.file, {
      ...facts,
      origin,
      kind: active
        ? source.kind === 'error'
          ? 'route-error'
          : 'route-access'
        : 'route-rotation',
      action: active ? 'truncate' : generation.sealed ? 'remove' : 'read-only',
    });
  }
}

/**
 * The files an `extraLogs` declaration names. An app log lies in the deployment's state
 * tree; an nginx log lies there too, or in the shared nginx directory under a name that
 * carries one of the project's own route domains.
 */
async function collectExtras(
  builder: InventoryBuilder,
  input: LogInventoryInput,
  stateRoot: string,
  stateScope: LogScope,
): Promise<void> {
  const domains = input.subject.routes.flatMap((route) => route.domains);
  const nginxScope = scopeNginxExtra(stateRoot, domains);
  for (const extra of input.extraLogs) {
    const scope = extra.kind === 'app' ? stateScope : nginxScope;
    builder.declare(extra.id, extra.kind);
    if (extra.perCommit) {
      await builder.addCommitGenerations(extra.path, extra.id, scope);
      continue;
    }
    const active = await builder.add(
      extra.path,
      EXTRA_KINDS[extra.kind],
      'truncate',
      extra.id,
      scope,
    );
    if (extra.rotations)
      await builder.addRotations(
        active,
        extra.path,
        'extra-rotation',
        extra.id,
        [isSuffixRotation, isPm2Rotation],
        scope,
      );
  }
}

/**
 * Every log file of one deployment, the single list the window reads and a reset acts on.
 *
 * Nothing is found by globbing: a file is here because the manifest's process rows, the
 * node's route ledgers or a declared extra log name it, and a rotation is here because an
 * exact filename rule over the same directory claims it. Every file lies in the scope its
 * source is allowed (an allow-list), outside the never-touch list and the epoch store, and
 * passes the filesystem guards (real parent, regular file, one link); a file that fails one
 * is reported as blocked rather than quietly dropped.
 */
export async function collectLogInventory(
  input: LogInventoryInput,
): Promise<LogInventory> {
  const { runtimeRoot } = input.subject;
  const builder = new InventoryBuilder(runtimeRoot, input.protectedPaths ?? []);
  const stateRoot = path.join(runtimeRoot, 'state');
  const stateScope = scopeBelow(stateRoot);
  await collectPm2(builder, input, stateScope);
  for (const target of input.subject.systemdTargets) {
    builder.declare(target.unit, 'app');
    if (target.logRelativePath === null) {
      builder.unavailable.push({ origin: target.unit, reason: 'journal-source' });
      continue;
    }
    await builder.add(
      path.join(stateRoot, target.logRelativePath),
      'systemd-file',
      'truncate',
      target.unit,
      stateScope,
    );
  }
  for (const route of input.routeLogs) await collectRouteLog(builder, route);
  await collectExtras(builder, input, stateRoot, stateScope);
  return builder.inventory();
}
