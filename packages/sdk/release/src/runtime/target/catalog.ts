import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import {
  type RuntimeDefinition,
  RuntimeDefinitionSchema,
  RuntimeIdSchema,
  type RuntimeProposal,
  RuntimeProposalSchema,
} from '../../contract/runtime-owner.ts';

const RuntimeCatalogSchema = z.strictObject({
  schema: z.literal('runtime-catalog/v1'),
  revision: z.number().int().nonnegative(),
  definitions: z.array(RuntimeDefinitionSchema).max(1_024),
  proposals: z.array(RuntimeProposalSchema).max(1_024),
});
type RuntimeCatalog = z.infer<typeof RuntimeCatalogSchema>;

type RuntimeCatalogOutcome =
  | { status: 'ok'; catalogRevision: number; definition: RuntimeDefinition }
  | {
      status: 'not-found' | 'stale-revision' | 'already-exists';
      catalogRevision: number;
    };

interface RuntimeCatalogStore {
  read(): Promise<RuntimeCatalog>;
  write(
    expectedRevision: number,
    catalog: RuntimeCatalog,
  ): Promise<'written' | 'stale-revision'>;
}

export function createFileRuntimeCatalogStore(stateRoot: string): RuntimeCatalogStore {
  const file = path.join(path.resolve(stateRoot), 'runtime-owner', 'catalog.json');
  return {
    async read() {
      return readFile(file, 'utf8')
        .then((body) => RuntimeCatalogSchema.parse(JSON.parse(body)))
        .catch((error: NodeJS.ErrnoException) => {
          if (isMissing(error))
            return RuntimeCatalogSchema.parse({
              schema: 'runtime-catalog/v1',
              revision: 0,
              definitions: [],
              proposals: [],
            });
          throw error;
        });
    },
    async write(expectedRevision, catalog) {
      const current = await this.read();
      if (current.revision !== expectedRevision) return 'stale-revision';
      await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
      await writeFileAtomic(
        file,
        `${JSON.stringify(RuntimeCatalogSchema.parse(catalog), null, 2)}\n`,
        { mode: 0o640 },
      );
      return 'written';
    },
  };
}

export function createRuntimeCatalog(store: RuntimeCatalogStore) {
  async function mutate(
    expectedRevision: number,
    resultId: string,
    change: (catalog: RuntimeCatalog) => RuntimeCatalogOutcome | RuntimeCatalog,
  ): Promise<RuntimeCatalogOutcome> {
    const current = await store.read();
    if (current.revision !== expectedRevision)
      return { status: 'stale-revision', catalogRevision: current.revision };
    const changed = change(current);
    if ('status' in changed) return changed;
    const next = RuntimeCatalogSchema.parse({
      ...changed,
      revision: current.revision + 1,
    });
    if ((await store.write(current.revision, next)) === 'stale-revision') {
      const latest = await store.read();
      return { status: 'stale-revision', catalogRevision: latest.revision };
    }
    const definition = next.definitions.find((entry) => entry.id === resultId);
    return definition
      ? { status: 'ok', catalogRevision: next.revision, definition }
      : { status: 'not-found', catalogRevision: next.revision };
  }

  return {
    list: () => store.read(),
    async describe(id: string) {
      RuntimeIdSchema.parse(id);
      const catalog = await store.read();
      return {
        catalogRevision: catalog.revision,
        definition: catalog.definitions.find((entry) => entry.id === id) ?? null,
      };
    },
    async search(query: string) {
      const needle = query.trim().toLocaleLowerCase();
      const catalog = await store.read();
      return {
        catalogRevision: catalog.revision,
        definitions: catalog.definitions.filter((entry) =>
          `${entry.id} ${entry.label}`.toLocaleLowerCase().includes(needle),
        ),
      };
    },
    register(expectedRevision: number, definition: RuntimeDefinition) {
      const candidate = RuntimeDefinitionSchema.parse(definition);
      return mutate(expectedRevision, candidate.id, (catalog) =>
        catalog.definitions.some((entry) => entry.id === candidate.id)
          ? { status: 'already-exists', catalogRevision: catalog.revision }
          : { ...catalog, definitions: [...catalog.definitions, candidate] },
      );
    },
    update(expectedRevision: number, definition: RuntimeDefinition) {
      const candidate = RuntimeDefinitionSchema.parse(definition);
      return mutate(expectedRevision, candidate.id, (catalog) => {
        const previous = catalog.definitions.find((entry) => entry.id === candidate.id);
        if (!previous) return { status: 'not-found', catalogRevision: catalog.revision };
        if (candidate.revision !== previous.revision + 1)
          return { status: 'stale-revision', catalogRevision: catalog.revision };
        return {
          ...catalog,
          definitions: catalog.definitions.map((entry) =>
            entry.id === candidate.id ? candidate : entry,
          ),
        };
      });
    },
    async remove(
      expectedRevision: number,
      id: string,
      expectedDefinitionRevision: number,
    ): Promise<
      | {
          status: 'removed';
          catalogRevision: number;
          definition: RuntimeDefinition;
        }
      | {
          status: 'not-found' | 'stale-revision';
          catalogRevision: number;
        }
    > {
      RuntimeIdSchema.parse(id);
      const current = await store.read();
      if (current.revision !== expectedRevision)
        return { status: 'stale-revision', catalogRevision: current.revision };
      const definition = current.definitions.find((entry) => entry.id === id);
      if (!definition) return { status: 'not-found', catalogRevision: current.revision };
      if (definition.revision !== expectedDefinitionRevision)
        return { status: 'stale-revision', catalogRevision: current.revision };
      const next = {
        ...current,
        revision: current.revision + 1,
        definitions: current.definitions.filter((entry) => entry.id !== id),
      };
      if (
        (await store.write(current.revision, RuntimeCatalogSchema.parse(next))) ===
        'stale-revision'
      )
        return {
          status: 'stale-revision',
          catalogRevision: (await store.read()).revision,
        };
      return { status: 'removed', catalogRevision: next.revision, definition };
    },
    async propose(input: Omit<RuntimeProposal, 'id' | 'status'>) {
      const current = await store.read();
      const proposal = RuntimeProposalSchema.parse({
        ...input,
        id: randomUUID(),
        status: 'review-only',
      });
      const next = RuntimeCatalogSchema.parse({
        ...current,
        revision: current.revision + 1,
        proposals: [...current.proposals, proposal],
      });
      if ((await store.write(current.revision, next)) === 'stale-revision')
        throw new Error('runtime-catalog-concurrent-write');
      return proposal;
    },
  };
}
export type RuntimeCatalogOwner = ReturnType<typeof createRuntimeCatalog>;
