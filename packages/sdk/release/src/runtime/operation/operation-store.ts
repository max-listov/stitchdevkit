import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import {
  ignoreMissing,
  isMissing,
  readdirOrEmpty,
  readTextOrNull,
} from '../../../../src/fs-presence.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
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

export function createFileRuntimeOperationStore(
  stateRoot: string,
): RuntimeOperationStore {
  const root = path.join(path.resolve(stateRoot), 'runtime-owner', 'operations');
  const read = async (file: string): Promise<RuntimeOperation | null> => {
    let body: string;
    try {
      body = await readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
    return RuntimeOperationSchema.parse(JSON.parse(body));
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
