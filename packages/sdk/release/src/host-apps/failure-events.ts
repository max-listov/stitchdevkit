import { rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { HostAppFailureEventCursorSchema } from '../node/read/read-cursors.ts';
import { createActiveRuntimeManifestInventoryReader } from '../read-only/active-runtime-manifest-inventory.ts';
import { DEFAULT_HOST_APPS_CATALOG_FILE, readHostAppsCatalog } from './catalog.ts';
import type { HostAppIdentity } from './contract.ts';
import {
  type HostAppFailureEvent,
  type HostAppFailureEventSlice,
  HostAppFailureEventSliceSchema,
} from './contract-events.ts';
import { CURSOR_PRUNE_INTERVAL_MS, MAX_CURSOR_FILES } from './cursor-store.ts';
import {
  CaptureEnvironmentSchema,
  type HostAppCaptureEnvironment,
  type HostAppFailureCaptureResult,
  HostAppFailureCaptureResultSchema,
  resolveCaptureTarget,
  resolveTarget,
} from './failure-capture.ts';
import {
  CURSOR_TTL_MS,
  type CursorState,
  createFailureCursorStore,
} from './failure-cursor.ts';
import {
  appendFailureEvent,
  digest,
  MAX_SLICE_BYTES,
  MAX_SLICE_ITEMS,
  readFailureJournal,
} from './failure-journal.ts';
import { selector } from './row-projection.ts';

export function createHostAppFailureEvents(
  input: {
    catalogFile?: string;
    stateRoot?: string;
    now?: () => Date;
    maximumJournalBytes?: number;
    cursorPruneIntervalMs?: number;
    maximumCursorFiles?: number;
  } = {},
) {
  const catalogFile = path.resolve(input.catalogFile ?? DEFAULT_HOST_APPS_CATALOG_FILE);
  const stateRoot = path.resolve(input.stateRoot ?? path.dirname(catalogFile));
  const now = input.now ?? (() => new Date());
  const pruneIntervalMs = z
    .number()
    .int()
    .nonnegative()
    .max(3_600_000)
    .parse(input.cursorPruneIntervalMs ?? CURSOR_PRUNE_INTERVAL_MS);
  const maximumCursorFiles = z
    .number()
    .int()
    .min(1)
    .max(MAX_CURSOR_FILES)
    .parse(input.maximumCursorFiles ?? MAX_CURSOR_FILES);
  const cursors = createFailureCursorStore({
    directory: path.join(stateRoot, 'failure-event-cursors'),
    now,
    pruneIntervalMs,
    maximumFiles: maximumCursorFiles,
  });

  async function capture(captureInput: {
    phase: 'start' | 'stop';
    target: string;
    environment: HostAppCaptureEnvironment;
  }): Promise<HostAppFailureCaptureResult> {
    const environment = CaptureEnvironmentSchema.parse(captureInput.environment);
    const catalog = await readHostAppsCatalog(catalogFile);
    const resolved = await resolveCaptureTarget({
      catalog,
      target: captureInput.target,
      releaseSha: environment.releaseSha,
    });
    if (resolved.status !== 'ok') {
      return HostAppFailureCaptureResultSchema.parse({
        status: 'unavailable',
        reason: resolved.reason,
      });
    }
    if (captureInput.phase === 'stop' && environment.serviceResult === 'success') {
      return { status: 'ignored', reason: 'clean-stop' };
    }
    const kind: HostAppFailureEvent['kind'] =
      captureInput.phase === 'start'
        ? 'new-invocation'
        : environment.serviceResult === 'oom-kill'
          ? 'oom-kill'
          : environment.serviceResult
            ? 'terminal-failure'
            : 'unverifiable';
    const unitBindingSha256 = digest({ unit: resolved.unit });
    const occurredAt = now().toISOString();
    const eventBase: Omit<HostAppFailureEvent, 'sequence'> = {
      schema: 'host-app-failure-event/v1',
      eventId: digest({
        identity: resolved.identity,
        releaseSha: environment.releaseSha,
        unitBindingSha256,
        invocationId: environment.invocationId,
        kind,
      }),
      identity: resolved.identity,
      releaseSha: environment.releaseSha,
      catalogRevision: catalog.revision,
      catalogRevisionSha256: resolved.catalogRevisionSha256,
      unitBindingSha256,
      invocationId: environment.invocationId,
      kind,
      occurredAt,
      serviceResult: environment.serviceResult ?? null,
      exitCode: environment.exitCode ?? null,
      exitStatus: environment.exitStatus ?? null,
    };
    const event = await appendFailureEvent({
      stateRoot,
      maximumJournalBytes: input.maximumJournalBytes,
      event: eventBase,
    });
    return HostAppFailureCaptureResultSchema.parse({ status: 'captured', event });
  }

  async function readSlice(
    target: string,
    limit = 100,
    cursor?: string,
  ): Promise<HostAppFailureEventSlice> {
    const boundedLimit = Math.min(Math.max(limit, 1), MAX_SLICE_ITEMS);
    const catalog = await readHostAppsCatalog(catalogFile);
    const resolved = await resolveTarget({ catalog, target });
    if (resolved.status !== 'ok') {
      return HostAppFailureEventSliceSchema.parse({
        schema: 'host-app-failure-event-slice/v1',
        status: 'unavailable',
        reason: resolved.reason,
      });
    }
    let afterSequence = 0;
    let presented: CursorState | null = null;
    if (cursor) {
      const restored = await cursors.read(cursor);
      if (restored.status === 'expired') {
        return { schema: 'host-app-failure-event-slice/v1', status: 'expired' };
      }
      if (restored.status === 'unavailable') {
        return {
          schema: 'host-app-failure-event-slice/v1',
          status: 'unavailable',
          reason: 'cursor-unavailable',
        };
      }
      if (canonicalJson(restored.state.identity) !== canonicalJson(resolved.identity)) {
        return {
          schema: 'host-app-failure-event-slice/v1',
          status: 'gap',
          reason: 'catalog-lineage-changed',
        };
      }
      if (restored.state.releaseSha !== resolved.releaseSha) {
        return {
          schema: 'host-app-failure-event-slice/v1',
          status: 'gap',
          reason: 'release-lineage-changed',
        };
      }
      if (restored.state.catalogRevisionSha256 !== resolved.catalogRevisionSha256) {
        return {
          schema: 'host-app-failure-event-slice/v1',
          status: 'gap',
          reason: 'catalog-lineage-changed',
        };
      }
      afterSequence = restored.state.afterSequence;
      presented = restored.state;
    }
    const journal = await readFailureJournal(stateRoot);
    if (journal.status === 'corrupt') {
      return {
        schema: 'host-app-failure-event-slice/v1',
        status: 'gap',
        reason: 'evidence-corrupt',
      };
    }
    if (journal.status === 'unavailable' || journal.status === 'incompatible-contract') {
      return {
        schema: 'host-app-failure-event-slice/v1',
        status: 'unavailable',
        reason: 'evidence-unavailable',
      };
    }
    const oldest = journal.events[0]?.sequence;
    if (cursor && oldest !== undefined && afterSequence + 1 < oldest) {
      return {
        schema: 'host-app-failure-event-slice/v1',
        status: 'gap',
        reason: 'retention-gap',
      };
    }
    const candidates = journal.events.filter(
      (event) =>
        event.sequence > afterSequence &&
        canonicalJson(event.identity) === canonicalJson(resolved.identity) &&
        event.releaseSha === resolved.releaseSha,
    );
    const events: HostAppFailureEvent[] = [];
    let byteLength = 0;
    for (const event of candidates.slice(0, boundedLimit)) {
      const bytes = Buffer.byteLength(`${JSON.stringify(event)}\n`);
      if (events.length > 0 && byteLength + bytes > MAX_SLICE_BYTES) break;
      if (bytes > MAX_SLICE_BYTES) {
        return {
          schema: 'host-app-failure-event-slice/v1',
          status: 'unavailable',
          reason: 'evidence-unavailable',
        };
      }
      events.push(event);
      byteLength += bytes;
    }
    /*
     * A poll that learned nothing keeps the cursor it came with.
     *
     * Every read used to mint a new one, so a client asking a quiet target once
     * a second wrote a durable, fsynced file once a second and said nothing
     * about the node in between. The cursor it already holds still describes
     * exactly the same position: the lineage checks above proved the identity,
     * the release and the catalog revision unchanged, and with no events
     * delivered `afterSequence` is the number already written in it.
     *
     * It is still rotated once the half-life passes, because the alternative is
     * worse than the churn: a faithful poller would watch its own cursor expire
     * under it and be told to start again from the beginning of the journal.
     */
    const issuedAt = now();
    const reusable =
      cursor !== undefined &&
      presented !== null &&
      events.length === 0 &&
      Date.parse(presented.expiresAt) - issuedAt.getTime() > CURSOR_TTL_MS / 2;
    const nextCursor = reusable
      ? HostAppFailureEventCursorSchema.parse(cursor)
      : await cursors.issue(
          {
            identity: resolved.identity,
            releaseSha: resolved.releaseSha,
            catalogRevisionSha256: resolved.catalogRevisionSha256,
            afterSequence: events.at(-1)?.sequence ?? afterSequence,
          },
          { at: issuedAt },
        );
    if (reusable) await cursors.pruneWhenDue(issuedAt);
    return HostAppFailureEventSliceSchema.parse({
      schema: 'host-app-failure-event-slice/v1',
      status: 'ok',
      identity: resolved.identity,
      releaseSha: resolved.releaseSha,
      catalogRevision: catalog.revision,
      catalogRevisionSha256: resolved.catalogRevisionSha256,
      events,
      byteLength,
      cursor: nextCursor,
    });
  }

  return { capture, readSlice };
}

/** The capture the node installs, which systemd runs after each start and stop of a bound unit. */
const INSTALLED_EVENT_CAPTURE = '/usr/local/lib/stitchdevkit/apps/current/event-capture';

function dropIn(identity: HostAppIdentity, captureExecutable: string): string {
  const target = selector(identity);
  return [
    '[Service]',
    `ExecStartPost=-+${captureExecutable} start ${target}`,
    `ExecStopPost=-+${captureExecutable} stop ${target}`,
    '',
  ].join('\n');
}

export async function syncHostAppFailureEventBindings(
  input: {
    catalogFile?: string;
    targetRoot?: string;
    reload?: () => Promise<void>;
    /** The capture the drop-ins run; absent means the one the node installs. */
    captureExecutable?: string;
  } = {},
): Promise<void> {
  const captureExecutable = input.captureExecutable ?? INSTALLED_EVENT_CAPTURE;
  if (!/^\/[A-Za-z0-9_./@+-]+$/.test(captureExecutable))
    throw new Error(
      `host-apps-event-capture-path-unsupported: ${captureExecutable} is not an absolute path a unit line can carry unquoted`,
    );
  const catalogFile = path.resolve(input.catalogFile ?? DEFAULT_HOST_APPS_CATALOG_FILE);
  const targetRoot = path.resolve(input.targetRoot ?? '/');
  const catalog = await readHostAppsCatalog(catalogFile);
  const active = new Map<string, { identity: HostAppIdentity }>();
  const owned = new Set<string>();
  for (const deployment of catalog.deployments) {
    for (const target of deployment.ownedSystemdTargets) owned.add(target.unit);
    const inventory = await createActiveRuntimeManifestInventoryReader({
      runtimeRoot: deployment.runtimeRoot,
    })();
    if (inventory.status !== 'ok') continue;
    const manifest = inventory.deployments.find(
      (entry) =>
        canonicalJson(entry.manifest.identity) === canonicalJson(deployment.identity),
    )?.manifest;
    if (!manifest) continue;
    for (const target of manifest.targets) {
      if (target.kind === 'systemd' && target.operator) {
        const previous = active.get(target.unit);
        if (
          previous &&
          canonicalJson(previous.identity) !==
            canonicalJson({ ...deployment.identity, targetId: target.id })
        ) {
          throw new Error('Host app event binding unit is owned by multiple identities');
        }
        active.set(target.unit, {
          identity: { ...deployment.identity, targetId: target.id },
        });
      }
    }
  }
  let changed = false;
  for (const unit of owned) {
    const directory = path.join(targetRoot, 'etc/systemd/system', `${unit}.d`);
    const file = path.join(directory, '90-stitchdevkit-app-events.conf');
    const binding = active.get(unit);
    if (!binding) {
      if ((await readTextOrNull(file)) !== null) {
        await rm(file, { force: true });
        changed = true;
      }
      continue;
    }
    /*
     * A drop-in this node cannot write is a named refusal, not a stack trace.
     *
     * Measured on a live node: the boot unit that runs this reconcile is generated
     * with `ProtectSystem=strict` and one writable path, so the very write it
     * exists to make came back `EROFS: read-only file system, mkdir
     * '/etc/systemd/system/<unit>.d'`, the whole command died, and the caller was
     * handed `INTERNAL_SERVER_ERROR` with a bundled stack. Nothing in that names
     * the sandbox, and the reader goes looking for a broken disk. The sandbox is
     * fixed where it is written; this says what happened when a sandbox — anyone's
     * — forbids it.
     */
    await mkdirExactMode(directory, { mode: 0o755, recursive: true }).catch(
      (error: unknown) => {
        const code =
          error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
        throw new Error(
          `host-apps-event-binding-path-not-writable: ${directory} could not be created (${code}); a boot unit running this reconcile must list this path as writable`,
          { cause: error },
        );
      },
    );
    const value = dropIn(binding.identity, captureExecutable);
    const previous = await readTextOrNull(file);
    if (previous === value) continue;
    await writeFileAtomic(file, value, { mode: 0o644 });
    changed = true;
  }
  if (!changed) return;
  if (input.reload) await input.reload();
  else if (targetRoot === '/') {
    const result = await runStageCommand({
      command: 'systemctl',
      args: ['daemon-reload'],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (result.exitCode !== 0) throw new Error('Host app event binding reload failed');
  }
}
