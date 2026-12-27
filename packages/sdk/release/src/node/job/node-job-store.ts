import { readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { ignoreMissing, isMissing, readdirOrEmpty } from '../../../../src/fs-presence.ts';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';
import { type NodeJob, NodeJobSchema } from './node-job-contract.ts';

/**
 * The durable half of a job: where the record lives and who moves it.
 *
 * Deliberately the same shape as the operation store next door — a file per record,
 * an index by request id, a retirement bound — and deliberately a separate
 * directory. One store holding two record types would need a discriminator that
 * both readers agree on forever, and the two records have no field in common
 * except their timestamps.
 */

export interface NodeJobStore {
  withAdmission<T>(action: () => Promise<T>): Promise<T>;
  get(jobId: string): Promise<NodeJob | null>;
  findRequest(requestId: string): Promise<NodeJob | null>;
  listUnsettled(): Promise<NodeJob[]>;
  put(job: NodeJob): Promise<void>;
}

const RECORD = /^[0-9a-f-]{36}\.json$/;

export function createFileNodeJobStore(stateRoot: string): NodeJobStore {
  const root = path.join(path.resolve(stateRoot), 'runtime-owner', 'jobs');
  const read = async (file: string) =>
    readFile(file, 'utf8')
      .then((body) => NodeJobSchema.parse(JSON.parse(body)))
      .catch((error: NodeJS.ErrnoException) => {
        if (isMissing(error)) return null;
        throw error;
      });
  const unsettled = (job: NodeJob) => ['accepted', 'running'].includes(job.status);
  return {
    withAdmission: (action) =>
      withKernelFileLock(path.join(root, 'admission.lock'), action),
    get: (jobId) => read(path.join(root, `${z.uuid().parse(jobId)}.json`)),
    async findRequest(requestId) {
      const index = path.join(root, 'requests', `${z.uuid().parse(requestId)}.txt`);
      const jobId = await readFile(index, 'utf8')
        .then((value) => value.trim())
        .catch((error: unknown) => {
          if (isMissing(error)) return null;
          throw error;
        });
      if (jobId) {
        const indexed = await this.get(jobId);
        if (!indexed) throw new Error('node-job-request-index-dangling');
        return indexed;
      }
      // A crash can separate the durable record from its derived request index.
      const names = await readdir(root);
      for (const name of names.filter((entry) => RECORD.test(entry))) {
        const job = await read(path.join(root, name));
        if (job?.requestId === requestId) return job;
      }
      return null;
    },
    async listUnsettled() {
      const names = await readdir(root).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      });
      const jobs = await Promise.all(
        names
          .filter((name) => RECORD.test(name))
          .map((name) => read(path.join(root, name))),
      );
      return jobs.filter((entry): entry is NodeJob => entry !== null && unsettled(entry));
    },
    async put(job) {
      const parsed = NodeJobSchema.parse(job);
      await mkdirExactMode(path.join(root, 'requests'), { mode: 0o750, recursive: true });
      const target = path.join(root, `${parsed.jobId}.json`);
      await writeFileAtomic(target, `${JSON.stringify(parsed, null, 2)}\n`, {
        mode: 0o640,
      });
      const requestTarget = path.join(root, 'requests', `${parsed.requestId}.txt`);
      await writeFileAtomic(requestTarget, `${parsed.jobId}\n`, { mode: 0o640 });
      if (unsettled(parsed)) return;
      /* The same bound the operations keep, for the same reason: a node's disk. */
      const names = await readdirOrEmpty(root);
      const settled = (
        await Promise.all(
          names
            .filter((name) => RECORD.test(name))
            .map(async (name) => ({ name, job: await read(path.join(root, name)) })),
        )
      )
        .filter(
          (entry): entry is { name: string; job: NodeJob } =>
            entry.job !== null && !unsettled(entry.job),
        )
        .sort((left, right) => right.job.updatedAt.localeCompare(left.job.updatedAt));
      for (const retired of settled.slice(512)) {
        await unlink(path.join(root, retired.name)).catch(
          ignoreMissing('node job record'),
        );
        await unlink(path.join(root, 'requests', `${retired.job.requestId}.txt`)).catch(
          ignoreMissing('node job request'),
        );
      }
    },
  };
}
