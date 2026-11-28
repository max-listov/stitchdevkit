import { createServiceOperationStream } from '../../node/service/service-operation-stream.ts';
import { runtimeOwnerContract } from '../owner/owner-contract.ts';
import { requireRuntimeOwnerDescriptorOperation } from '../owner/owner-refusal.ts';
import type { OwnerTransport } from './owner-wire-transport.ts';

/** The long work a node declares it can run, started by name and never by command. */
export function ownerJobCalls({ post, callWithOutput }: OwnerTransport) {
  return {
    /**
     * What long work this node declares it can run.
     *
     * The command is deliberately not in the answer: a caller needs the name, the
     * parameters and the cost, and the path to the binary is the node's own business.
     */
    jobs: (requestId = crypto.randomUUID()) =>
      callWithOutput('jobs', { requestId }, runtimeOwnerContract.endpoints.jobs.output),
    /**
     * Start one declared job. The same `requestId` twice is the same job.
     *
     * There is no parameter here for a command and no field for one in the contract.
     * What a node may be asked to run is what it declared; a name it does not know is
     * refused by name.
     */
    startJob: (
      name: string,
      jobArguments: Record<string, string | number | boolean> = {},
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'job-start',
        { requestId, name, arguments: jobArguments },
        runtimeOwnerContract.endpoints['job-start'].output,
      ),
    job: (jobId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'job-status',
        { requestId, jobId },
        runtimeOwnerContract.endpoints['job-status'].output,
      ),
    cancelJob: (jobId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'job-cancel',
        { requestId, jobId },
        runtimeOwnerContract.endpoints['job-cancel'].output,
      ),
    observeJob: (
      jobId: string,
      options: {
        afterSequence?: number;
        requestId?: string;
        signal?: AbortSignal;
      } = {},
    ) => {
      const declared = requireRuntimeOwnerDescriptorOperation('job-observe');
      const payload = runtimeOwnerContract.endpoints['job-observe'].input.parse({
        requestId: options.requestId ?? crypto.randomUUID(),
        jobId,
        ...(options.afterSequence === undefined
          ? {}
          : { afterSequence: options.afterSequence }),
      });
      return createServiceOperationStream({
        open: (signal) => post(declared.path, payload, signal),
        item: runtimeOwnerContract.endpoints['job-observe'].stream.item,
        maxFrameBytes: declared.limits.responseBytes,
        ...(options.signal ? { signal: options.signal } : {}),
        name: 'node-job-observation',
      });
    },
  };
}
