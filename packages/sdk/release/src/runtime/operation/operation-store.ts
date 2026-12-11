import { readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  ignoreMissing,
  isMissing,
  lstatOrNull,
  mkdirExactMode,
  parseJsonOrNull,
  readdirOrEmpty,
  readTextOrNull,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import {
  RuntimeDefinitionSchema,
  RuntimeObservedIdentitySchema,
  RuntimeResourceSchema,
} from '../../contract/runtime-owner.ts';
import { RuntimePlanSchema } from '../target/plan.ts';

export const RuntimeOperationSchema = z.strictObject({
  schema: z.literal('runtime-operation/v1'),
  operationId: z.uuid(),
  requestId: z.uuid(),
  requestDigest: Sha256HexSchema,
  planDigest: Sha256HexSchema,
  definitionId: z.string().min(1),
  definitionRevision: z.number().int().positive(),
  definition: RuntimeDefinitionSchema.optional(),
  plan: RuntimePlanSchema.optional(),
  catalogTransition: z
    .strictObject({
      expectedCatalogRevision: z.number().int().nonnegative(),
      fromDefinitionRevision: z.number().int().positive(),
      previewDigest: Sha256HexSchema,
    })
    .optional(),
  run: z.strictObject({
    schema: z.literal('runtime-run/v1'),
    runId: z.uuid(),
    definitionId: z.string().min(1),
    definitionRevision: z.number().int().positive(),
    planDigest: Sha256HexSchema,
    resources: z.array(RuntimeResourceSchema),
    createdAt: UtcInstantSchema,
  }),
  status: z.enum([
    'accepted',
    'running',
    'succeeded',
    'partial',
    'failed',
    'cancelled',
    'unknown',
  ]),
  sequence: z.number().int().nonnegative(),
  phases: z.array(
    z.strictObject({
      actionId: z.string().min(1),
      phase: z.enum([
        'pending',
        'effect-started',
        'ready',
        'reused',
        'stopped',
        'failed',
        'compensated',
        'unknown',
      ]),
      acquired: z.boolean(),
      identity: RuntimeObservedIdentitySchema.nullable(),
      reason: z.string().min(1).max(1_024).nullable(),
      updatedAt: UtcInstantSchema,
    }),
  ),
  cancelRequested: z.boolean(),
  createdAt: UtcInstantSchema,
  updatedAt: UtcInstantSchema,
});

export type RuntimeOperation = z.infer<typeof RuntimeOperationSchema>;

export interface RuntimeOperationStore {
  get(operationId: string): Promise<RuntimeOperation | null>;
  findRequest(requestId: string): Promise<RuntimeOperation | null>;
  listUnsettled(): Promise<RuntimeOperation[]>;
  put(operation: RuntimeOperation): Promise<void>;
}

const UNSETTLED_OPERATION_STATUSES = new Set(['accepted', 'running']);

/** Exact `0.309.x` PM2 target shape retired in `0.310.0`. */
const LegacyPm2OperationTargetSchema = z.strictObject({
  kind: z.literal('pm2'),
  managerScope: z.string().min(1).max(256),
  osUid: z.number().int().nonnegative(),
  pmId: z.number().int().nonnegative(),
});

/** Valid non-PM2 target used solely to validate the rest of a settled legacy record strictly. */
const LEGACY_PM2_VALIDATION_PLACEHOLDER_TARGET = {
  kind: 'process',
  checkoutRoot: '/',
  executable: '/usr/bin/true',
  args: [],
};

interface SettledLegacyPm2Operation {
  operationId: string;
  requestId: string;
  definitionId: string;
  status: Exclude<RuntimeOperation['status'], 'accepted' | 'running'>;
}

interface QuarantinedLegacyPm2Operation {
  operationId: string;
  requestId: string;
  definitionId: string;
  sourceFile: string;
  archiveFile: string;
  requestSourceFile: string | null;
  requestArchiveFile: string | null;
}

function replaceLegacyPm2Targets(
  entries: unknown,
): { items: unknown[]; replaced: number } | null {
  if (!Array.isArray(entries)) return null;
  let replaced = 0;
  const items = entries.map((entry) => {
    const record = z.record(z.string(), z.unknown()).safeParse(entry);
    if (!record.success) return entry;
    if (!LegacyPm2OperationTargetSchema.safeParse(record.data.target).success)
      return entry;
    replaced += 1;
    return { ...record.data, target: LEGACY_PM2_VALIDATION_PLACEHOLDER_TARGET };
  });
  return { items, replaced };
}

/**
 * Classifies a JSON record that failed `RuntimeOperationSchema` as a settled historical `0.309.x`
 * PM2 operation ONLY when:
 * - its status is terminal/settled (never `accepted` or `running`);
 * - it contains at least one exact `0.309.x` `kind: "pm2"` target;
 * - replacing only those validated PM2 targets makes the entire record pass strict
 *   `RuntimeOperationSchema`.
 *
 * Any active/unsettled PM2 operation, malformed PM2 target, unknown target kind, or extra field
 * returns `null` so callers stay fail-closed.
 */
function classifySettledLegacyPm2Operation(
  raw: unknown,
): SettledLegacyPm2Operation | null {
  const record = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!record.success) return null;
  const document = record.data;
  if (document.schema !== 'runtime-operation/v1') return null;
  if (
    typeof document.status !== 'string' ||
    UNSETTLED_OPERATION_STATUSES.has(document.status)
  ) {
    return null;
  }

  let pm2Targets = 0;
  const candidate: Record<string, unknown> = { ...document };
  if (Object.hasOwn(document, 'definition') && document.definition !== undefined) {
    const definition = z.record(z.string(), z.unknown()).safeParse(document.definition);
    if (!definition.success) return null;
    const actions = replaceLegacyPm2Targets(definition.data.actions);
    if (actions === null) return null;
    pm2Targets += actions.replaced;
    candidate.definition = { ...definition.data, actions: actions.items };
  }

  const run = z.record(z.string(), z.unknown()).safeParse(document.run);
  if (!run.success) return null;
  const resources = replaceLegacyPm2Targets(run.data.resources);
  if (resources === null) return null;
  pm2Targets += resources.replaced;
  candidate.run = { ...run.data, resources: resources.items };

  if (pm2Targets === 0) return null;
  const validated = RuntimeOperationSchema.safeParse(candidate);
  if (!validated.success) return null;
  if (validated.data.status === 'accepted' || validated.data.status === 'running') {
    return null;
  }
  return {
    operationId: validated.data.operationId,
    requestId: validated.data.requestId,
    definitionId: validated.data.definitionId,
    status: validated.data.status,
  };
}

/** Restores legacy PM2 operation files moved during an install that subsequently rolled back. */
export async function restoreQuarantinedLegacyPm2Operations(
  quarantined: readonly QuarantinedLegacyPm2Operation[],
): Promise<void> {
  for (const entry of quarantined.toReversed()) {
    await mkdirExactMode(path.dirname(entry.sourceFile), {
      mode: 0o750,
      recursive: true,
    });
    await rename(entry.archiveFile, entry.sourceFile).catch(
      ignoreMissing('archived legacy pm2 operation record'),
    );
    if (entry.requestSourceFile && entry.requestArchiveFile) {
      await mkdirExactMode(path.dirname(entry.requestSourceFile), {
        mode: 0o750,
        recursive: true,
      });
      await rename(entry.requestArchiveFile, entry.requestSourceFile).catch(
        ignoreMissing('archived legacy pm2 operation request'),
      );
    }
  }
}

/**
 * Moves settled historical `0.309.x` `kind: "pm2"` operation files out of the active operations
 * directory into `runtime-owner/legacy-pm2-operations/` during `apps-install`.
 *
 * Active/unsettled PM2 operations, valid current operations, and corrupt files are left untouched
 * so strict readers continue to fail closed on them.
 */
export async function quarantineLegacyPm2RuntimeOperations(stateRoot: string): Promise<{
  archiveRoot: string;
  quarantined: QuarantinedLegacyPm2Operation[];
}> {
  const runtimeOwnerRoot = path.join(path.resolve(stateRoot), 'runtime-owner');
  const operationsRoot = path.join(runtimeOwnerRoot, 'operations');
  const archiveRoot = path.join(runtimeOwnerRoot, 'legacy-pm2-operations');
  const names = (await readdirOrEmpty(operationsRoot))
    .filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
    .sort();
  const quarantined: QuarantinedLegacyPm2Operation[] = [];
  let archiveCreated = false;
  let requestsArchiveCreated = false;
  try {
    for (const name of names) {
      const sourceFile = path.join(operationsRoot, name);
      const body = await readTextOrNull(sourceFile);
      if (body === null) continue;
      const raw = parseJsonOrNull(body);
      if (raw === null) continue;
      if (RuntimeOperationSchema.safeParse(raw).success) continue;
      const legacy = classifySettledLegacyPm2Operation(raw);
      if (legacy === null) continue;
      if (!archiveCreated) {
        await mkdirExactMode(archiveRoot, { mode: 0o750, recursive: true });
        archiveCreated = true;
      }
      const archiveFile = path.join(archiveRoot, name);
      await rename(sourceFile, archiveFile);
      let requestSourceFile: string | null = null;
      let requestArchiveFile: string | null = null;
      const candidateRequest = path.join(
        operationsRoot,
        'requests',
        `${legacy.requestId}.txt`,
      );
      if ((await lstatOrNull(candidateRequest))?.isFile() === true) {
        if (!requestsArchiveCreated) {
          await mkdirExactMode(path.join(archiveRoot, 'requests'), {
            mode: 0o750,
            recursive: true,
          });
          requestsArchiveCreated = true;
        }
        const archivedRequest = path.join(
          archiveRoot,
          'requests',
          `${legacy.requestId}.txt`,
        );
        const movedRequest = await rename(candidateRequest, archivedRequest)
          .then(() => true)
          .catch((error: unknown) => {
            if (isMissing(error)) return false;
            throw error;
          });
        if (movedRequest) {
          requestSourceFile = candidateRequest;
          requestArchiveFile = archivedRequest;
        }
      }
      quarantined.push({
        operationId: legacy.operationId,
        requestId: legacy.requestId,
        definitionId: legacy.definitionId,
        sourceFile,
        archiveFile,
        requestSourceFile,
        requestArchiveFile,
      });
    }
  } catch (error) {
    if (quarantined.length > 0) {
      try {
        await restoreQuarantinedLegacyPm2Operations(quarantined);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          'legacy-pm2-operation-quarantine-rollback-failed',
          { cause: error },
        );
      }
    }
    throw error;
  }
  return { archiveRoot, quarantined };
}

export function createFileRuntimeOperationStore(
  stateRoot: string,
): RuntimeOperationStore {
  const root = path.join(path.resolve(stateRoot), 'runtime-owner', 'operations');
  const reportedLegacyIds = new Set<string>();
  const read = async (file: string): Promise<RuntimeOperation | null> => {
    let body: string;
    try {
      body = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    const raw: unknown = JSON.parse(body);
    const parsed = RuntimeOperationSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    const legacy = classifySettledLegacyPm2Operation(raw);
    if (legacy !== null) {
      if (!reportedLegacyIds.has(legacy.operationId)) {
        reportedLegacyIds.add(legacy.operationId);
        console.error(
          `→ runtime-operation-store: skipped settled legacy pm2 operation ${legacy.operationId} (${legacy.definitionId}, status=${legacy.status}); run devkit-apps-install to archive legacy pm2 operation records`,
        );
      }
      return null;
    }
    throw parsed.error;
  };
  return {
    get: (id) => read(path.join(root, `${z.uuid().parse(id)}.json`)),
    async findRequest(requestId) {
      const index = path.join(root, 'requests', `${z.uuid().parse(requestId)}.txt`);
      const operationId = (await readTextOrNull(index))?.trim() ?? null;
      if (operationId) return this.get(operationId);
      const names = await readdirOrEmpty(root);
      for (const name of names.filter((candidate) =>
        /^[0-9a-f-]{36}\.json$/.test(candidate),
      )) {
        const operation = await read(path.join(root, name));
        if (operation?.requestId === requestId) return operation;
      }
      return null;
    },
    async listUnsettled() {
      const names = await readdirOrEmpty(root);
      const operations = await Promise.all(
        names
          .filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
          .map((name) => read(path.join(root, name))),
      );
      return operations.filter(
        (entry): entry is RuntimeOperation =>
          entry !== null && ['accepted', 'running'].includes(entry.status),
      );
    },
    async put(operation) {
      const parsed = RuntimeOperationSchema.parse(operation);
      await mkdirExactMode(path.join(root, 'requests'), { mode: 0o750, recursive: true });
      const target = path.join(root, `${parsed.operationId}.json`);
      await writeFileAtomic(target, `${JSON.stringify(parsed, null, 2)}\n`, {
        mode: 0o640,
      });
      const requestTarget = path.join(root, 'requests', `${parsed.requestId}.txt`);
      await writeFileAtomic(requestTarget, `${parsed.operationId}\n`, {
        mode: 0o640,
      });
      if (!['accepted', 'running'].includes(parsed.status)) {
        const names = await readdirOrEmpty(root);
        const settled = (
          await Promise.all(
            names
              .filter((name) => /^[0-9a-f-]{36}\.json$/.test(name))
              .map(async (name) => ({
                name,
                operation: await read(path.join(root, name)),
              })),
          )
        )
          .filter(
            (entry): entry is { name: string; operation: RuntimeOperation } =>
              entry.operation !== null &&
              !['accepted', 'running'].includes(entry.operation.status),
          )
          .sort((left, right) =>
            right.operation.updatedAt.localeCompare(left.operation.updatedAt),
          );
        for (const retired of settled.slice(2_048)) {
          await unlink(path.join(root, retired.name)).catch(
            ignoreMissing('runtime operation record'),
          );
          await unlink(
            path.join(root, 'requests', `${retired.operation.requestId}.txt`),
          ).catch(ignoreMissing('runtime operation request'));
        }
      }
    },
  };
}
