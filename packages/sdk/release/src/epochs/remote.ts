import { overranCommandBound, parseJsonOrNull } from '../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { type CapturedCommand, runStageCommand } from '../engine/command.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import { buildRemoteShellCommand } from '../transports/remote-shell.ts';
import type {
  EpochBaseline,
  EpochOpenRequest,
  EpochOpenResult,
  ExtraLogDeclaration,
  ResetOutcome,
  ResetPreview,
} from './baseline-contract.ts';
import {
  type NodeEpochRefusalCode,
  type NodeEpochRequest,
  type NodeEpochResponse,
  NodeEpochResponseSchema,
  type NodeEpochResult,
  type NodeEpochSubjectResult,
  type NodeEpochWindowResult,
} from './node-contract.ts';

/**
 * How the repository side asks the node: a function from a request to the node's response.
 *
 * The ssh transport is the production one; a test hands the node-side operations over in
 * process.
 */
export type EpochTransport = (request: NodeEpochRequest) => Promise<NodeEpochResponse>;

type EpochRemoteFailure =
  | 'node-unreachable'
  | 'node-timeout'
  | 'node-output-too-large'
  | 'malformed-response';

/** The node could not be asked, or what it answered is not a response. */
export class EpochRemoteError extends Error {
  readonly code: EpochRemoteFailure;
  constructor(code: EpochRemoteFailure, detail: string, options?: ErrorOptions) {
    super(`epoch-remote-${code}: ${detail}`, options);
    this.name = 'EpochRemoteError';
    this.code = code;
  }
}

/** The node answered and said no; its code is one of a closed list. */
export class EpochNodeRefusal extends Error {
  readonly code: NodeEpochRefusalCode;
  constructor(code: NodeEpochRefusalCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'EpochNodeRefusal';
    this.code = code;
  }
}

const QUICK_TIMEOUT_MS = 30_000;
/** A window reads every project log from the epoch's start under its own 120 s budget, and a reset runs readiness checks. */
const LONG_TIMEOUT_MS = 300_000;
const CONNECT_TIMEOUT_SECONDS = 20;
/** The largest answer is a window with its capped tables, well under this. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;

function timeoutFor(request: NodeEpochRequest): number {
  return request.op === 'window' || request.op === 'reset-execute'
    ? LONG_TIMEOUT_MS
    : QUICK_TIMEOUT_MS;
}

/** `<op> --key value … --json`: strings as written, everything else as one JSON token. */
export function nodeEpochArguments(request: NodeEpochRequest): string[] {
  const flags = Object.entries(request)
    .filter(([key]) => key !== 'op')
    .flatMap(([key, value]) => [
      `--${key}`,
      typeof value === 'string' ? value : JSON.stringify(value),
    ]);
  return [request.op, ...flags, '--json'];
}

function parseResponse(stdout: string): NodeEpochResponse | null {
  const parsed = NodeEpochResponseSchema.safeParse(parseJsonOrNull(stdout));
  return parsed.success ? parsed.data : null;
}

interface SshEpochTransportInput {
  sshHost: string;
  /** Directory the ssh client runs in. */
  cwd: string;
  ssh?: string;
  /** The command name on the node's PATH. */
  command?: string;
  /** Replaces the per-operation time bound. */
  timeoutMs?: number;
}

/**
 * `ssh <host> node-epoch <op> --flag value --json`, bounded in time and output.
 *
 * The node's stdout is read as a response whatever the exit status: a refusal is a
 * response with a non-zero status. What is not one is an error that names which of the
 * four things happened, with the ssh client's stderr tail kept for the operator.
 */
export function sshEpochTransport(input: SshEpochTransportInput): EpochTransport {
  return async (request) => {
    let outcome: CapturedCommand;
    try {
      outcome = await runStageCommand({
        command: input.ssh ?? 'ssh',
        args: [
          '-o',
          'BatchMode=yes',
          '-o',
          `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
          '--',
          input.sshHost,
          buildRemoteShellCommand([
            input.command ?? 'node-epoch',
            ...nodeEpochArguments(request),
          ]),
        ],
        cwd: input.cwd,
        timeoutMs: input.timeoutMs ?? timeoutFor(request),
        descendants: {
          leave:
            'an ssh ControlPersist master from the operator configuration serves the next connection',
        },
        output: { capture: { maxBytes: MAX_RESPONSE_BYTES }, exit: 'judge' },
      });
    } catch (cause) {
      if (overranCommandBound(cause, 'timeout'))
        throw new EpochRemoteError('node-timeout', `${request.op} on ${input.sshHost}`, {
          cause,
        });
      if (overranCommandBound(cause, 'output-budget'))
        throw new EpochRemoteError(
          'node-output-too-large',
          `${request.op} on ${input.sshHost}`,
          { cause },
        );
      throw new EpochRemoteError(
        'node-unreachable',
        `${input.sshHost}: ${describeFailure(cause)}`,
        { cause },
      );
    }
    const response = parseResponse(outcome.stdout);
    if (response) return response;
    if (outcome.exitCode !== 0)
      throw new EpochRemoteError(
        'node-unreachable',
        `${input.sshHost} exited ${outcome.exitCode}: ${outcome.stderr.slice(-STDERR_TAIL_CHARS)}`,
      );
    throw new EpochRemoteError(
      'malformed-response',
      `${request.op} on ${input.sshHost} answered something that is not a node-epoch response`,
    );
  };
}

/** The six operations as typed calls; each insists on the response shape its operation owns. */
export interface EpochNodeClient {
  subject: () => Promise<NodeEpochSubjectResult>;
  baseline: () => Promise<EpochBaseline | null>;
  writeBaseline: (request: EpochOpenRequest) => Promise<EpochOpenResult>;
  window: (from: string) => Promise<NodeEpochWindowResult>;
  previewReset: () => Promise<ResetPreview>;
  executeReset: (digest: string) => Promise<ResetOutcome>;
}

/** Narrows a result to the one an operation owns; a type predicate, so no cast is needed. */
function isResultOf<Schema extends NodeEpochResult['schema']>(
  result: NodeEpochResult,
  schema: Schema,
): result is Extract<NodeEpochResult, { schema: Schema }> {
  return result.schema === schema;
}

export function createEpochNodeClient(input: {
  transport: EpochTransport;
  identity: ReleaseObservationIdentity;
  extraLogs: readonly ExtraLogDeclaration[];
}): EpochNodeClient {
  const { identity } = input;
  const extras = [...input.extraLogs];
  /** One operation: the node's refusal becomes an error, and only the answer the operation owns is accepted. */
  async function ask<Schema extends NodeEpochResult['schema']>(
    request: NodeEpochRequest,
    schema: Schema,
  ) {
    const response = await input.transport(request);
    if (response.schema === 'node-epoch-refusal/v1')
      throw new EpochNodeRefusal(response.code, response.detail);
    if (!isResultOf(response, schema))
      throw new EpochRemoteError(
        'malformed-response',
        `${request.op} was answered with ${response.schema}`,
      );
    return response;
  }
  return {
    subject: () => ask({ op: 'subject', identity }, 'node-epoch-subject/v1'),
    baseline: async () =>
      (await ask({ op: 'baseline-read', identity }, 'node-epoch-baseline/v1')).baseline,
    writeBaseline: async (request) =>
      (await ask({ op: 'baseline-write', request }, 'node-epoch-baseline-write/v1')).open,
    window: (from) =>
      ask({ op: 'window', identity, extras, from }, 'node-epoch-window/v1'),
    previewReset: async () =>
      (
        await ask(
          { op: 'reset-preview', identity, extras },
          'node-epoch-reset-preview/v1',
        )
      ).preview,
    executeReset: async (digest) =>
      (
        await ask(
          { op: 'reset-execute', identity, extras, digest },
          'node-epoch-reset-execute/v1',
        )
      ).outcome,
  };
}
