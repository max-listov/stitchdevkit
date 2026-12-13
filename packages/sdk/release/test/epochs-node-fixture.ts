import type { ReachableReleaseProject } from '../src/contract/project.ts';
import type { EpochJournalReader } from '../src/epochs/journal-reader.ts';
import { runNodeEpoch } from '../src/epochs/node-cli.ts';
import {
  type NodeEpochRequest,
  NodeEpochRequestSchema,
  type NodeEpochResponse,
  NodeEpochResponseSchema,
} from '../src/epochs/node-contract.ts';
import { executeNodeEpoch, type NodeEpochEnvironment } from '../src/epochs/node-ops.ts';
import { type EpochTransport, nodeEpochArguments } from '../src/epochs/remote.ts';
import type { ReleaseRunsRead } from '../src/epochs/subject.ts';
import { readSystemdResources } from '../src/epochs/systemd-resources.ts';
import type { EpochHost } from './epochs-host-fixture.ts';

const ROOT_UID = 0;
export const UNPRIVILEGED_UID = 1000;

/** A project whose identity is the staged node's deployment and whose host is never dialled. */
export const stagedProject: Pick<
  ReachableReleaseProject,
  'id' | 'deployment' | 'observation' | 'sshHost'
> = {
  id: 'sample-app',
  sshHost: 'staged-node',
  observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
};

const NO_RELEASE_RUNS: ReleaseRunsRead = {
  runs: [],
  coverageStartsAt: null,
  gap: true,
  stoppedBecause: null,
};

/** The node-side environment over a staged node: its files are real, its clock and uid are chosen. */
export function stagedNodeEnvironment(
  node: EpochHost,
  options: {
    uid?: number;
    timeZone?: string;
    now?: () => Date;
    runs?: ReleaseRunsRead;
    /** The node's release journal cannot be read, for this reason. */
    runsFail?: string;
    readJournal?: EpochJournalReader;
  } = {},
): NodeEpochEnvironment {
  const host = node.host();
  return {
    uid: () => options.uid ?? ROOT_UID,
    nodeStateRoot: node.nodeStateRoot,
    now: options.now ?? (() => new Date()),
    timeZone: options.timeZone ?? 'UTC',
    resolveSubject: async () => node.subject,
    routeOwnership: async () => node.ownership,
    readSystemd: (targets) => readSystemdResources(targets),
    readRuns: async () => {
      if (options.runsFail !== undefined) throw new Error(options.runsFail);
      return options.runs ?? NO_RELEASE_RUNS;
    },
    ...(host.inspectWriters ? { inspectWriters: host.inspectWriters } : {}),
    ...(options.readJournal ? { readJournal: options.readJournal } : {}),
  };
}

/** One `node-epoch` invocation through its argument grammar, the way ssh would deliver it. */
export async function callNodeEpoch(
  environment: NodeEpochEnvironment,
  request: NodeEpochRequest,
): Promise<{ exitCode: number; response: NodeEpochResponse; stdout: string }> {
  const out: string[] = [];
  const exitCode = await runNodeEpoch({
    args: nodeEpochArguments(request),
    environment,
    write: (value) => out.push(value),
  });
  const stdout = out.join('');
  return {
    exitCode,
    response: NodeEpochResponseSchema.parse(JSON.parse(stdout)),
    stdout,
  };
}

/**
 * The node-side operations run in this process, through the wire form: a request is parsed
 * and a response survives JSON, so both sides reject what a real node would.
 */
export function inProcessTransport(environment: NodeEpochEnvironment): EpochTransport {
  return async (request) =>
    NodeEpochResponseSchema.parse(
      JSON.parse(
        JSON.stringify(
          await executeNodeEpoch(NodeEpochRequestSchema.parse(request), environment),
        ),
      ),
    );
}
