import { realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { orNullWhenAbsent, orNullWhenAbsentSync } from '../../../src/fs-presence.ts';

/** macOS `FSEvents.h` event stream flag indicating subdirectories must be rescanned. */
export const FSEVENT_FLAG_MUST_SCAN_SUBDIRS = 0x00000001;
/** macOS `FSEvents.h` event stream flag indicating user-space event drops. */
export const FSEVENT_FLAG_USER_DROPPED = 0x00000002;
/** macOS `FSEvents.h` event stream flag indicating kernel-space event drops. */
export const FSEVENT_FLAG_KERNEL_DROPPED = 0x00000004;
/** Bitmask covering all macOS FSEvents drop flags ignored by chokidar 3.x. */
export const FSEVENT_DROP_FLAGS_MASK =
  FSEVENT_FLAG_MUST_SCAN_SUBDIRS |
  FSEVENT_FLAG_USER_DROPPED |
  FSEVENT_FLAG_KERNEL_DROPPED;

export type FsEventDropFlag = 'MustScanSubDirs' | 'UserDropped' | 'KernelDropped';

/** Decode macOS FSEvents drop flags from a raw `FSEventStreamEventFlags` bitmask. */
export function describeFsEventDropFlags(flags: number): FsEventDropFlag[] {
  const names: FsEventDropFlag[] = [];
  if ((flags & FSEVENT_FLAG_MUST_SCAN_SUBDIRS) !== 0) names.push('MustScanSubDirs');
  if ((flags & FSEVENT_FLAG_USER_DROPPED) !== 0) names.push('UserDropped');
  if ((flags & FSEVENT_FLAG_KERNEL_DROPPED) !== 0) names.push('KernelDropped');
  return names;
}

export type FsEventsStopHandle = () => void | Promise<void>;

export type FsEventsWatchSubscription = (
  root: string,
  onEvent: (eventPath: string, flags: number) => void,
) => FsEventsStopHandle | Promise<FsEventsStopHandle>;

export interface ViteMissedEventsModuleNode {
  readonly file?: string | null;
  readonly transformResult?: unknown;
}

export interface ViteMissedEventsServer {
  readonly config: { readonly root: string };
  readonly moduleGraph: {
    readonly fileToModulesMap: ReadonlyMap<
      string,
      ReadonlySet<ViteMissedEventsModuleNode>
    >;
  };
  readonly watcher: {
    emit(event: 'change', file: string): unknown;
  };
  readonly httpServer?: {
    once(event: 'close', listener: () => void): unknown;
  } | null;
}

export interface ViteMissedEventsOptions {
  readonly watchRoot?: string;
  readonly watchFsEvents?: FsEventsWatchSubscription;
  readonly statMtimeMs?: (file: string) => Promise<number | null>;
  readonly platform?: NodeJS.Platform;
  readonly log?: (message: string) => void;
}

export interface ViteMissedEventsPlugin {
  readonly name: 'devkit-vite-missed-file-events';
  readonly apply: 'serve';
  configureServer(server: ViteMissedEventsServer): Promise<void>;
  load(id: string): Promise<undefined>;
  transform(code: string, id: string): Promise<undefined>;
  closeBundle(): Promise<void>;
  /** Wait for any in-flight drop reconciliation to settle (useful for deterministic tests). */
  flush(): Promise<void>;
}

interface NativeFsEventsModule {
  watch(
    root: string,
    handler: (eventPath: string, flags: number, id: string) => void,
  ): () => Promise<void> | void;
}

function isNativeFsEventsModule(value: unknown): value is NativeFsEventsModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'watch' in value &&
    typeof value.watch === 'function'
  );
}

function stripModuleIdQuery(id: string): string | null {
  if (id.length === 0 || id.startsWith('\0')) return null;
  const queryIndex = id.indexOf('?');
  const hashIndex = id.indexOf('#');
  let end = id.length;
  if (queryIndex >= 0 && queryIndex < end) end = queryIndex;
  if (hashIndex >= 0 && hashIndex < end) end = hashIndex;
  const clean = id.slice(0, end);
  if (clean.length === 0 || !path.isAbsolute(clean)) return null;
  return clean;
}

function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  return orNullWhenAbsentSync(() => realpathSync(resolved)) ?? resolved;
}

function canonicalWithinScope(normFile: string, normScope: string): boolean {
  if (normFile === normScope) return true;
  const scopePrefix = normScope.endsWith(path.sep)
    ? normScope
    : `${normScope}${path.sep}`;
  return normFile.startsWith(scopePrefix);
}

async function defaultStatMtimeMs(file: string): Promise<number | null> {
  const metadata = await orNullWhenAbsent(() => stat(file));
  return metadata === null ? null : metadata.mtimeMs;
}

function loadNativeFsEvents(watchRoot: string): NativeFsEventsModule | null {
  const bases: string[] = [path.join(watchRoot, 'package.json')];
  try {
    const watchRequire = createRequire(path.join(watchRoot, 'package.json'));
    bases.push(watchRequire.resolve('vite/package.json'));
  } catch {
    // tolerates: vite/package.json may not be resolvable directly from watchRoot.
  }
  bases.push(import.meta.url);

  for (const base of bases) {
    try {
      const requireFn = createRequire(base);
      const loaded: unknown = requireFn('fsevents');
      if (isNativeFsEventsModule(loaded)) return loaded;
    } catch {
      // tolerates: fsevents is an optional macOS dependency resolved from the consumer workspace or vite.
    }
  }
  return null;
}

function hasTransformedModule(
  server: ViteMissedEventsServer,
  file: string,
  canonicalFile: string,
): boolean {
  const direct = server.moduleGraph.fileToModulesMap.get(file);
  if (direct !== undefined) {
    for (const mod of direct) {
      if (mod.transformResult !== null && mod.transformResult !== undefined) {
        return true;
      }
    }
  }
  if (canonicalFile !== file) {
    const resolved = server.moduleGraph.fileToModulesMap.get(canonicalFile);
    if (resolved !== undefined) {
      for (const mod of resolved) {
        if (mod.transformResult !== null && mod.transformResult !== undefined) {
          return true;
        }
      }
    }
  }
  return false;
}

interface PendingDrop {
  readonly eventPath: string;
  readonly flags: readonly FsEventDropFlag[];
  readonly fullScan: boolean;
}

/**
 * Vite dev-server plugin that listens for macOS FSEvents drop flags (`MustScanSubDirs`,
 * `UserDropped`, `KernelDropped`) that chokidar 3.x silently discards, compares disk `mtime`
 * against the load-time `mtime` of transformed modules, and emits `change` events directly to
 * Vite's watcher without polling or timers.
 */
export function createViteMissedEventsPlugin(
  options: ViteMissedEventsOptions = {},
): ViteMissedEventsPlugin {
  const statMtimeMs = options.statMtimeMs ?? defaultStatMtimeMs;
  const platform = options.platform ?? process.platform;
  const log =
    options.log ??
    ((message: string) => console.error(`[desktop-dev-vite-events] ${message}`));

  const loadedMtimes = new Map<string, number>();
  const loadedByHook = new Set<string>();
  const pendingDrops: PendingDrop[] = [];
  let activeServer: ViteMissedEventsServer | null = null;
  let stopSubscription: FsEventsStopHandle | null = null;
  let drainPromise: Promise<void> | null = null;

  async function recordFileMtime(file: string): Promise<void> {
    const mtimeMs =
      options.statMtimeMs !== undefined
        ? await statMtimeMs(file)
        : (orNullWhenAbsentSync(() => statSync(file))?.mtimeMs ?? null);
    if (mtimeMs !== null) {
      loadedMtimes.set(file, mtimeMs);
    }
  }

  async function reconcileBatch(batch: readonly PendingDrop[]): Promise<void> {
    const server = activeServer;
    if (server === null) return;
    const fullScan = batch.some((drop) => drop.fullScan);
    const rawScopes = [...new Set(batch.map((drop) => drop.eventPath))];
    const canonicalScopes = fullScan ? [] : rawScopes.map(canonicalPath);
    const allFlags = [...new Set(batch.flatMap((drop) => drop.flags))];
    const changedFiles: string[] = [];
    let checkedCount = 0;

    for (const [file, recordedMtimeMs] of [...loadedMtimes.entries()]) {
      if (activeServer === null) return;
      const normFile = canonicalPath(file);
      if (
        !fullScan &&
        !canonicalScopes.some((scope) => canonicalWithinScope(normFile, scope))
      ) {
        continue;
      }
      if (!hasTransformedModule(server, file, normFile)) continue;
      checkedCount += 1;
      const currentMtimeMs = await statMtimeMs(file);
      if (activeServer === null) return;
      if (currentMtimeMs === null || currentMtimeMs === recordedMtimeMs) continue;
      loadedMtimes.set(file, currentMtimeMs);
      server.watcher.emit('change', file);
      changedFiles.push(file);
    }

    const flagText = allFlags.join('|');
    const scopeText = rawScopes[0] ?? server.config.root;
    if (changedFiles.length > 0) {
      log(
        `FSEvents drop (${flagText}) at ${scopeText}: checked ${checkedCount} transformed module(s), re-emitted change for ${changedFiles.length}: ${changedFiles.join(', ')}`,
      );
    } else {
      log(
        `FSEvents drop (${flagText}) at ${scopeText}: checked ${checkedCount} transformed module(s), 0 changed`,
      );
    }
  }

  function scheduleDrain(): Promise<void> {
    if (drainPromise === null) {
      drainPromise = (async () => {
        try {
          while (pendingDrops.length > 0 && activeServer !== null) {
            const batch = pendingDrops.splice(0, pendingDrops.length);
            try {
              await reconcileBatch(batch);
            } catch (error) {
              log(
                `FSEvents drop reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        } finally {
          drainPromise = null;
        }
      })();
    }
    return drainPromise;
  }

  function handleRawFsEvent(eventPath: string, flags: number): void {
    if (activeServer === null) return;
    const dropFlags = describeFsEventDropFlags(flags);
    if (dropFlags.length === 0) return;
    const fullScan =
      (flags & (FSEVENT_FLAG_USER_DROPPED | FSEVENT_FLAG_KERNEL_DROPPED)) !== 0;
    pendingDrops.push({ eventPath, flags: dropFlags, fullScan });
    void scheduleDrain();
  }

  async function stopWatcher(): Promise<void> {
    activeServer = null;
    pendingDrops.length = 0;
    const stop = stopSubscription;
    stopSubscription = null;
    if (stop !== null) {
      await stop();
    }
  }

  return {
    name: 'devkit-vite-missed-file-events',
    apply: 'serve',

    async configureServer(server: ViteMissedEventsServer): Promise<void> {
      activeServer = server;
      const watchRoot = options.watchRoot ?? server.config.root;
      if (options.watchFsEvents !== undefined) {
        stopSubscription = await options.watchFsEvents(watchRoot, handleRawFsEvent);
      } else if (platform === 'darwin') {
        const fsevents = loadNativeFsEvents(watchRoot);
        if (fsevents === null) {
          log(
            `fsevents module not found from ${watchRoot}; FSEvents drop reconciliation is inactive`,
          );
        } else {
          stopSubscription = fsevents.watch(watchRoot, (eventPath, flags) =>
            handleRawFsEvent(eventPath, flags),
          );
        }
      }
      server.httpServer?.once('close', () => {
        void stopWatcher().catch((error: unknown) => {
          log(
            `FSEvents watcher close failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      });
    },

    async load(id: string): Promise<undefined> {
      const file = stripModuleIdQuery(id);
      if (file === null) return undefined;
      await recordFileMtime(file);
      loadedByHook.add(file);
      return undefined;
    },

    async transform(_code: string, id: string): Promise<undefined> {
      const file = stripModuleIdQuery(id);
      if (file === null) return undefined;
      if (loadedByHook.delete(file)) return undefined;
      await recordFileMtime(file);
      return undefined;
    },

    async closeBundle(): Promise<void> {
      await stopWatcher();
    },

    async flush(): Promise<void> {
      while (
        drainPromise !== null ||
        (pendingDrops.length > 0 && activeServer !== null)
      ) {
        await (drainPromise ?? scheduleDrain());
      }
    },
  };
}
