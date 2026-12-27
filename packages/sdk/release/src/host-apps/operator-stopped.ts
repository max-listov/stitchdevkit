import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { type HostAppIdentity, HostAppIdentitySchema } from './contract.ts';
import { selector } from './row-projection.ts';

const OPERATOR_STOPPED_SCHEMA = 'host-apps-operator-stopped/v1';
const OPERATOR_STOPPED_MAX_BYTES = 262_144;
const STATE_DIR_MODE = 0o750;
const STATE_FILE_MODE = 0o640;

const OperatorStoppedEntrySchema = z.strictObject({
  identity: HostAppIdentitySchema,
  unit: z.string().min(1),
  releaseSha: GitShaSchema,
  stoppedAt: UtcInstantSchema,
});

const OperatorStoppedStoreSchema = z.strictObject({
  schema: z.literal(OPERATOR_STOPPED_SCHEMA),
  targets: z.array(OperatorStoppedEntrySchema),
});

export type OperatorStoppedEntry = z.infer<typeof OperatorStoppedEntrySchema>;

/** File path holding intentionally operator-stopped catalog release targets on a node. */
function operatorStoppedFile(stateRoot: string): string {
  return path.join(stateRoot, 'operator-stopped.json');
}

async function readOperatorStoppedStore(
  stateRoot: string,
): Promise<z.infer<typeof OperatorStoppedStoreSchema>> {
  const filePath = operatorStoppedFile(stateRoot);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (isMissing(error)) {
      return { schema: OPERATOR_STOPPED_SCHEMA, targets: [] };
    }
    throw new Error(`operator-stopped-unreadable: ${filePath}`, { cause: error });
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > OPERATOR_STOPPED_MAX_BYTES) {
      throw new Error(`operator-stopped-unsafe: ${filePath}`);
    }
    const raw = await handle.readFile('utf8');
    const parsed = OperatorStoppedStoreSchema.safeParse(parseJsonOrNull(raw));
    if (!parsed.success) {
      throw new Error(`operator-stopped-corrupt: ${filePath}`);
    }
    return parsed.data;
  } finally {
    await handle.close();
  }
}

async function writeOperatorStoppedStoreUnderLock(
  stateRoot: string,
  store: z.infer<typeof OperatorStoppedStoreSchema>,
): Promise<void> {
  await mkdirExactMode(stateRoot, { mode: STATE_DIR_MODE, recursive: true });
  const sorted = OperatorStoppedStoreSchema.parse({
    schema: OPERATOR_STOPPED_SCHEMA,
    targets: [...store.targets].sort((left, right) =>
      selector(left.identity).localeCompare(selector(right.identity)),
    ),
  });
  await writeFileAtomic(
    operatorStoppedFile(stateRoot),
    `${JSON.stringify(sorted, null, 2)}\n`,
    { mode: STATE_FILE_MODE, durability: 'directory' },
  );
}

/** Read all intentionally stopped catalog release targets keyed by canonical selector. */
export async function readOperatorStoppedTargets(
  stateRoot: string,
): Promise<ReadonlyMap<string, OperatorStoppedEntry>> {
  const store = await readOperatorStoppedStore(stateRoot);
  return new Map(store.targets.map((entry) => [selector(entry.identity), entry]));
}

/** Whether `identity` at `releaseSha` is currently marked intentionally stopped by an operator. */
export function isTargetOperatorStopped(
  stopped: ReadonlyMap<string, OperatorStoppedEntry>,
  identity: HostAppIdentity,
  releaseSha: string,
): boolean {
  const entry = stopped.get(selector(identity));
  return entry !== undefined && entry.releaseSha === releaseSha;
}

/** Persist that an operator intentionally stopped one catalog release target. */
export async function markOperatorStoppedTarget(input: {
  readonly stateRoot: string;
  readonly identity: HostAppIdentity;
  readonly unit: string;
  readonly releaseSha: string;
  readonly now?: () => Date;
}): Promise<void> {
  await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'operator-stopped' },
    async () => {
      const store = await readOperatorStoppedStore(input.stateRoot);
      const key = selector(input.identity);
      const retained = store.targets.filter((entry) => selector(entry.identity) !== key);
      retained.push(
        OperatorStoppedEntrySchema.parse({
          identity: input.identity,
          unit: input.unit,
          releaseSha: input.releaseSha,
          stoppedAt: (input.now ?? (() => new Date()))().toISOString(),
        }),
      );
      await writeOperatorStoppedStoreUnderLock(input.stateRoot, {
        schema: OPERATOR_STOPPED_SCHEMA,
        targets: retained,
      });
    },
  );
}

/** Clear the operator-stopped intent for one catalog release target. */
export async function clearOperatorStoppedTarget(input: {
  readonly stateRoot: string;
  readonly identity: HostAppIdentity;
}): Promise<void> {
  await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'operator-stopped' },
    async () => {
      const store = await readOperatorStoppedStore(input.stateRoot);
      const key = selector(input.identity);
      const retained = store.targets.filter((entry) => selector(entry.identity) !== key);
      if (retained.length === store.targets.length) return;
      await writeOperatorStoppedStoreUnderLock(input.stateRoot, {
        schema: OPERATOR_STOPPED_SCHEMA,
        targets: retained,
      });
    },
  );
}

/** Clear all operator-stopped intents belonging to one deployment (e.g. on deploy or retirement). */
export async function clearOperatorStoppedForDeployment(input: {
  readonly stateRoot: string;
  readonly identity: ReleaseObservationIdentity;
}): Promise<void> {
  await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'operator-stopped' },
    async () => {
      const store = await readOperatorStoppedStore(input.stateRoot);
      const retained = store.targets.filter(
        (entry) =>
          entry.identity.projectId !== input.identity.projectId ||
          entry.identity.deploymentId !== input.identity.deploymentId ||
          entry.identity.environment !== input.identity.environment,
      );
      if (retained.length === store.targets.length) return;
      await writeOperatorStoppedStoreUnderLock(input.stateRoot, {
        schema: OPERATOR_STOPPED_SCHEMA,
        targets: retained,
      });
    },
  );
}
