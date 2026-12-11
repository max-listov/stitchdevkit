import path from 'node:path';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { readHostAppsCatalog } from '../../host-apps/catalog.ts';
import {
  discoverManagedSystemdDevStands,
  hostAppIdentityOfDevStandUnit,
  loadDevStandPassportsByRoot,
} from '../../host-apps/dev-stand-discovery.ts';
import { discoverManagedLaunchdDevStands } from '../../host-apps/launchd-dev-stand-discovery.ts';
import { readHostAppsFileLog } from '../../host-apps/log-file-reader.ts';
import { selector as hostAppSelector } from '../../host-apps/row-projection.ts';
import { defaultDarwinLaunchdPaths } from '../../supervisor/launchd-managed-plist.ts';
import {
  NODE_TARGET_LOG_PAGE_SCHEMA_ID,
  type NodeTargetLogLine,
  type NodeTargetLogPageWriter,
  NodeTargetLogPageWriterSchema,
  type NodeTargetLogSelector,
} from './contract.ts';
import {
  decodeTargetLogCursor,
  encodeTargetLogCursor,
  type TargetLogBinding,
  targetLogBindingDigest,
} from './target-log-cursor.ts';

const PROFILE_RELATIVE_SUFFIX = '/etc/stitchdevkit/apps-profile.json';
const DARWIN_PROFILE_RELATIVE_SUFFIXES = [
  '/Library/Application Support/StitchDevKit/apps/profile.json',
  '/Library/Application Support/stitchdevkit/apps-profile.json',
];

export type ResolvedTargetLogBinding =
  | { readonly kind: 'journal'; readonly unit: string; readonly namespace: string | null }
  | {
      readonly kind: 'file';
      readonly unit: string;
      readonly namespace: null;
      readonly logPath: string;
    };

export function inferSystemdUnitDirForTargetLog(input: {
  readonly profileFile?: string;
  readonly systemdUnitDir?: string | null;
}): string | null {
  if (input.systemdUnitDir !== undefined) return input.systemdUnitDir;
  if (input.profileFile === undefined) {
    return path.join(nodeTargetRoot({}), 'etc/systemd/system');
  }
  const normalized = path.resolve(input.profileFile);
  if (normalized.endsWith(PROFILE_RELATIVE_SUFFIX)) {
    const impliedRoot =
      normalized.slice(0, -PROFILE_RELATIVE_SUFFIX.length) || path.posix.sep;
    return path.join(impliedRoot, 'etc/systemd/system');
  }
  return null;
}

export function inferLaunchdAgentsDirForTargetLog(input: {
  readonly profileFile?: string;
  readonly launchdAgentsDir?: string | null;
}): string | null {
  if (input.launchdAgentsDir !== undefined) return input.launchdAgentsDir;
  if (input.profileFile !== undefined) {
    const normalized = path.resolve(input.profileFile);
    for (const suffix of DARWIN_PROFILE_RELATIVE_SUFFIXES) {
      if (normalized.endsWith(suffix)) {
        const impliedHome = normalized.slice(0, -suffix.length) || path.posix.sep;
        return path.join(impliedHome, 'Library/LaunchAgents');
      }
    }
    return null;
  }
  return defaultDarwinLaunchdPaths().agentsDir;
}

function matchesDevStandSelector(
  selectorInput: NodeTargetLogSelector,
  entry: { readonly unit: string; readonly standId: string; readonly roleId: string },
  identity: {
    readonly projectId: string;
    readonly deploymentId: string;
    readonly environment: string;
    readonly targetId: string;
  },
  canonicalSelector: string,
): boolean {
  if ('unit' in selectorInput) {
    return entry.unit === selectorInput.unit;
  }
  if ('selector' in selectorInput) {
    const raw = selectorInput.selector;
    return (
      canonicalSelector === raw ||
      entry.unit === raw ||
      entry.standId === raw ||
      `${entry.standId}/${entry.roleId}` === raw
    );
  }
  const exactIdentityMatch =
    identity.projectId === selectorInput.deployment.projectId &&
    identity.deploymentId === selectorInput.deployment.deploymentId &&
    identity.environment === selectorInput.deployment.environment &&
    identity.targetId === selectorInput.role;
  if (exactIdentityMatch) return true;
  return (
    entry.standId === selectorInput.deployment.deploymentId &&
    entry.roleId === selectorInput.role &&
    (selectorInput.deployment.environment === 'development' ||
      selectorInput.deployment.environment === 'quick-run')
  );
}

/**
 * Resolve one declared release, DEV-stand, or quick-run target across catalog deployments,
 * Linux systemd units, and macOS LaunchAgents. Returns `null` when absent or ambiguous.
 */
export async function resolveDeclaredTargetLogBinding(
  selectorInput: NodeTargetLogSelector,
  options: {
    readonly catalogFile: string;
    readonly profileFile?: string;
    readonly systemdUnitDir?: string | null;
    readonly launchdAgentsDir?: string | null;
    readonly platform?: NodeJS.Platform;
  },
): Promise<ResolvedTargetLogBinding | null> {
  const catalog = await readHostAppsCatalog(options.catalogFile);
  const matches: ResolvedTargetLogBinding[] = [];
  const catalogUnits = new Set<string>();
  const usedSelectors = new Set<string>();

  for (const deployment of catalog.deployments) {
    for (const target of deployment.targets) {
      if (target.kind !== 'systemd') continue;
      catalogUnits.add(target.unit);
      const identity = { ...deployment.identity, targetId: target.id };
      const canonical = hostAppSelector(identity);
      usedSelectors.add(canonical);
      const namespace =
        target.operator?.log?.kind === 'journal'
          ? (target.operator.log.namespace ?? null)
          : null;
      const appName = target.operator?.app;
      const processName = target.operator?.process ?? target.id;
      const matched =
        'unit' in selectorInput
          ? target.unit === selectorInput.unit
          : 'selector' in selectorInput
            ? canonical === selectorInput.selector ||
              target.unit === selectorInput.selector ||
              appName === selectorInput.selector ||
              (appName !== undefined &&
                `${appName}/${processName}` === selectorInput.selector)
            : deployment.identity.projectId === selectorInput.deployment.projectId &&
              deployment.identity.deploymentId ===
                selectorInput.deployment.deploymentId &&
              deployment.identity.environment === selectorInput.deployment.environment &&
              target.id === selectorInput.role;
      if (matched) {
        matches.push({ kind: 'journal', unit: target.unit, namespace });
      }
    }
  }

  const effectivePlatform = options.platform ?? process.platform;
  if (effectivePlatform === 'darwin' || options.launchdAgentsDir !== undefined) {
    const launchdAgentsDir = inferLaunchdAgentsDirForTargetLog({
      ...(options.profileFile !== undefined ? { profileFile: options.profileFile } : {}),
      ...(options.launchdAgentsDir !== undefined
        ? { launchdAgentsDir: options.launchdAgentsDir }
        : {}),
    });
    if (launchdAgentsDir !== null) {
      const discovered = await discoverManagedLaunchdDevStands({ launchdAgentsDir });
      const eligible = discovered.entries.filter(
        (entry) => !catalogUnits.has(entry.unit),
      );
      const passports = await loadDevStandPassportsByRoot(eligible);
      for (const entry of eligible) {
        const passport = passports.get(entry.projectRoot);
        const identity = hostAppIdentityOfDevStandUnit(entry, passport, usedSelectors);
        const canonical = hostAppSelector(identity);
        if (matchesDevStandSelector(selectorInput, entry, identity, canonical)) {
          matches.push({
            kind: 'file',
            unit: entry.label,
            namespace: null,
            logPath: entry.logPath,
          });
        }
      }
    }
  } else if (options.profileFile !== undefined || options.systemdUnitDir !== undefined) {
    const systemdUnitDir = inferSystemdUnitDirForTargetLog({
      ...(options.profileFile !== undefined ? { profileFile: options.profileFile } : {}),
      ...(options.systemdUnitDir !== undefined
        ? { systemdUnitDir: options.systemdUnitDir }
        : {}),
    });
    const discovered = await discoverManagedSystemdDevStands({
      profileFile: options.profileFile ?? '/etc/stitchdevkit/apps-profile.json',
      systemdUnitDir,
    });
    const eligible = discovered.entries.filter(
      (entry) => entry.validUnit && !catalogUnits.has(entry.unit),
    );
    const passports = await loadDevStandPassportsByRoot(eligible);
    for (const entry of eligible) {
      const passport = passports.get(entry.projectRoot);
      const identity = hostAppIdentityOfDevStandUnit(entry, passport, usedSelectors);
      const canonical = hostAppSelector(identity);
      if (matchesDevStandSelector(selectorInput, entry, identity, canonical)) {
        matches.push({ kind: 'journal', unit: entry.unit, namespace: null });
      }
    }
  }

  return matches.length === 1 ? (matches[0] ?? null) : null;
}

function parseFileToken(
  token: string,
): { readonly dev: number; readonly ino: number; readonly offset: number } | null {
  const parts = /^file:(\d+):(\d+):(\d+)$/u.exec(token);
  if (parts === null) return null;
  const dev = Number(parts[1]);
  const ino = Number(parts[2]);
  const offset = Number(parts[3]);
  if (
    !Number.isSafeInteger(dev) ||
    !Number.isSafeInteger(ino) ||
    !Number.isSafeInteger(offset)
  ) {
    return null;
  }
  return { dev, ino, offset };
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { value: string; droppedBytes: number } {
  const full = Buffer.from(text, 'utf8');
  if (full.byteLength <= maxBytes) return { value: text, droppedBytes: 0 };
  const sliced = full.subarray(0, maxBytes).toString('utf8');
  return {
    value: sliced,
    droppedBytes: full.byteLength - Buffer.byteLength(sliced, 'utf8'),
  };
}

/** Read a file-backed LaunchAgent log into the canonical `node-target-log-page/v1` contract. */
export async function readFileTargetLogPage(input: {
  readonly binding: TargetLogBinding;
  readonly logPath: string;
  readonly cursor?: string;
  readonly direction?: 'older' | 'newer';
  readonly from?: 'tail' | 'head';
  readonly sinceMs?: number;
  readonly match?: string;
  readonly limit: number;
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}): Promise<NodeTargetLogPageWriter> {
  let fileCursor:
    | { readonly dev: number; readonly ino: number; readonly offset: number }
    | undefined;
  if (input.cursor !== undefined) {
    const decoded = decodeTargetLogCursor(input.cursor);
    if (decoded === null) {
      return NodeTargetLogPageWriterSchema.parse({
        schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
        status: 'gap',
        unit: input.binding.unit,
        namespace: null,
        lines: [],
        olderCursor: null,
        newerCursor: null,
        returnedBytes: 0,
        omittedBytes: 0,
        gap: { reason: 'cursor-lost', detail: 'cursor payload could not be decoded' },
      });
    }
    if (decoded.bindingDigest !== targetLogBindingDigest(input.binding)) {
      return NodeTargetLogPageWriterSchema.parse({
        schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
        status: 'gap',
        unit: input.binding.unit,
        namespace: null,
        lines: [],
        olderCursor: null,
        newerCursor: null,
        returnedBytes: 0,
        omittedBytes: 0,
        gap: {
          reason: 'unit-rebound',
          detail: 'target unit changed since cursor was issued',
        },
      });
    }
    const parsed = parseFileToken(decoded.journalCursor);
    if (parsed === null) {
      return NodeTargetLogPageWriterSchema.parse({
        schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
        status: 'gap',
        unit: input.binding.unit,
        namespace: null,
        lines: [],
        olderCursor: null,
        newerCursor: null,
        returnedBytes: 0,
        omittedBytes: 0,
        gap: { reason: 'cursor-lost', detail: 'file log cursor payload is invalid' },
      });
    }
    fileCursor = parsed;
  }

  const read = await readHostAppsFileLog({
    root: path.dirname(input.logPath),
    relativePath: path.basename(input.logPath),
    lines: input.limit,
    cursor: fileCursor,
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.sinceMs !== undefined ? { sinceMs: input.sinceMs } : {}),
    ...(input.match !== undefined ? { match: input.match } : {}),
    allowMissing: true,
    options: input.signal !== undefined ? { signal: input.signal } : {},
  });
  if (read.status === 'gap') {
    return NodeTargetLogPageWriterSchema.parse({
      schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
      status: 'gap',
      unit: input.binding.unit,
      namespace: null,
      lines: [],
      olderCursor: null,
      newerCursor: null,
      returnedBytes: 0,
      omittedBytes: 0,
      gap: { reason: 'journal-rotated', detail: read.reason },
    });
  }
  if (read.status === 'unavailable') {
    return NodeTargetLogPageWriterSchema.parse({
      schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
      status: 'not-found',
      unit: input.binding.unit,
      namespace: null,
      lines: [],
      olderCursor: null,
      newerCursor: null,
      returnedBytes: 0,
      omittedBytes: 0,
    });
  }

  const encodeOffset = (offset: number): string =>
    encodeTargetLogCursor(
      `file:${read.cursor.dev}:${read.cursor.ino}:${offset}`,
      input.binding,
    );
  const lines: NodeTargetLogLine[] = [];
  let returnedBytes = 0;
  let omittedBytes = 0;
  let budgetExhausted = false;
  let firstKeptStartOffset: number | null = null;
  let lastKeptEndOffset: number | null = null;
  for (let index = 0; index < read.entries.length; index += 1) {
    const entry = read.entries[index];
    if (entry === undefined) continue;
    const offsets = read.entryOffsets[index];
    const entryCursor = encodeOffset(offsets?.endOffset ?? read.newerCursor.offset);
    const messageBytes = Buffer.byteLength(entry.line, 'utf8');
    if (budgetExhausted) {
      omittedBytes += messageBytes;
      continue;
    }
    if (returnedBytes + messageBytes > input.maxBytes) {
      if (lines.length === 0) {
        const { value, droppedBytes } = truncateUtf8(entry.line, input.maxBytes);
        lines.push({
          cursor: entryCursor,
          at: entry.ts,
          stream: 'stdout',
          priority: null,
          pid: null,
          message: value,
          truncated: true,
        });
        firstKeptStartOffset = offsets?.startOffset ?? read.olderCursor.offset;
        lastKeptEndOffset = offsets?.endOffset ?? read.newerCursor.offset;
        returnedBytes += Buffer.byteLength(value, 'utf8');
        omittedBytes += droppedBytes;
      } else {
        omittedBytes += messageBytes;
      }
      budgetExhausted = true;
      continue;
    }
    lines.push({
      cursor: entryCursor,
      at: entry.ts,
      stream: 'stdout',
      priority: null,
      pid: null,
      message: entry.line,
      truncated: false,
    });
    if (firstKeptStartOffset === null) {
      firstKeptStartOffset = offsets?.startOffset ?? read.olderCursor.offset;
    }
    lastKeptEndOffset = offsets?.endOffset ?? read.newerCursor.offset;
    returnedBytes += messageBytes;
  }

  const olderCursor =
    lines.length > 0 && firstKeptStartOffset !== null
      ? encodeOffset(firstKeptStartOffset)
      : (input.cursor ?? encodeOffset(read.olderCursor.offset));
  const newerCursor =
    lines.length > 0 && lastKeptEndOffset !== null
      ? encodeOffset(lastKeptEndOffset)
      : input.cursor !== undefined && input.direction === 'older'
        ? input.cursor
        : encodeOffset(read.newerCursor.offset);

  return NodeTargetLogPageWriterSchema.parse({
    schema: NODE_TARGET_LOG_PAGE_SCHEMA_ID,
    status: lines.length > 0 ? 'lines' : 'idle',
    unit: input.binding.unit,
    namespace: null,
    lines,
    olderCursor,
    newerCursor,
    returnedBytes,
    omittedBytes,
  });
}
