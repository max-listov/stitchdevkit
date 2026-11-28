import { type NodeJob, NodeJobSchema } from '../../src/node/job/node-job-contract.ts';
import type { NodeJobStore } from '../../src/node/job/node-job-store.ts';
import {
  type RuntimeOperation,
  RuntimeOperationSchema,
  type RuntimeOperationStore,
} from '../../src/runtime/operation/operation-store.ts';
import type { createFileRuntimeCatalogStore } from '../../src/runtime/target/catalog.ts';

type RuntimeCatalogStore = ReturnType<typeof createFileRuntimeCatalogStore>;
type RuntimeCatalog = Awaited<ReturnType<RuntimeCatalogStore['read']>>;

/** What the file stores keep, kept in memory for a test that has no state root. */
export function createMemoryNodeJobStore(): NodeJobStore {
  const jobs = new Map<string, NodeJob>();
  let admission = Promise.resolve();
  const unsettled = (job: NodeJob) => ['accepted', 'running'].includes(job.status);
  return {
    withAdmission<T>(action: () => Promise<T>): Promise<T> {
      const result = admission.then(action);
      // tolerates: the action's own failure; it reaches the caller through result, and this chain only orders admissions.
      admission = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    async get(jobId) {
      return structuredClone(jobs.get(jobId) ?? null);
    },
    async findRequest(requestId) {
      return structuredClone(
        [...jobs.values()].find((entry) => entry.requestId === requestId) ?? null,
      );
    },
    async listUnsettled() {
      return [...jobs.values()].filter(unsettled).map((entry) => structuredClone(entry));
    },
    async put(job) {
      jobs.set(job.jobId, NodeJobSchema.parse(structuredClone(job)));
    },
  };
}

export function createMemoryRuntimeCatalogStore(): RuntimeCatalogStore {
  let current: RuntimeCatalog = {
    schema: 'runtime-catalog/v1',
    revision: 0,
    definitions: [],
    proposals: [],
  };
  return {
    async read() {
      return structuredClone(current);
    },
    async write(expectedRevision, catalog) {
      if (current.revision !== expectedRevision) return 'stale-revision';
      current = structuredClone(catalog);
      return 'written';
    },
  };
}

export function createMemoryRuntimeOperationStore(): RuntimeOperationStore {
  const operations = new Map<string, RuntimeOperation>();
  return {
    async get(id) {
      return structuredClone(operations.get(id) ?? null);
    },
    async findRequest(requestId) {
      return structuredClone(
        [...operations.values()].find((entry) => entry.requestId === requestId) ?? null,
      );
    },
    async listUnsettled() {
      return [...operations.values()]
        .filter((entry) => ['accepted', 'running'].includes(entry.status))
        .map((entry) => structuredClone(entry));
    },
    async put(operation) {
      operations.set(
        operation.operationId,
        RuntimeOperationSchema.parse(structuredClone(operation)),
      );
    },
  };
}
