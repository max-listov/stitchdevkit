import { z } from 'zod';
import { CodedError } from '../../../../src/coded-error.ts';
import { causeTree } from '../../terminal/cause-tree.ts';
import { NodeUpdateRefusal } from './refusal.ts';

export const NodeUpdateFailedInstallSchema = z.strictObject({
  schema: z.literal('node-surface-install-terminal/v1'),
  status: z.literal('failed'),
  selfVerification: z.enum(['failed', 'not-run']),
});

export class NodeUpdateCandidateProofFailed extends NodeUpdateRefusal {
  constructor(cause: unknown) {
    super('candidate-self-verification-failed', { cause });
  }
}

export function candidateProofFailed(error: unknown): boolean {
  for (const failure of causeTree(error))
    if (failure instanceof NodeUpdateCandidateProofFailed) return true;
  return false;
}

export class NodeUpdateInstallFailed extends NodeUpdateRefusal {
  constructor(
    public readonly selfVerification: 'failed' | 'not-run',
    cause: unknown,
    qualifier?: string,
  ) {
    super('candidate-install-failed', {
      cause,
      ...(qualifier === undefined ? {} : { qualifier }),
    });
  }
}

/**
 * The last line of a failed installer's diagnostics, when its failure has a code: the prefix and
 * one machine word. The installer names the code itself, from the error it ended on, and the
 * updater reads this line and nothing else of the diagnostics, which also carry whatever the
 * commands the installer ran printed. A terminal field would not do: the updater of the version
 * a node is on reads the terminal of the version it moves to, strictly.
 */
export const INSTALL_FAILURE_CODE_LINE = 'node-surface-install-failure-code: ';

const MACHINE_WORD = /^[a-z0-9-]{1,64}$/;
const SYSTEM_ERROR_CODE = /^E[A-Z0-9]{2,31}$/;

/** The code an error states, when it is one of the two kinds that are identifiers and not text. */
function statedCode(error: unknown): string | undefined {
  if (error instanceof CodedError) {
    /* The qualifier says how it failed (`exit-1-…`): without it the machine that asked knows only where. */
    const narrowed =
      error instanceof NodeUpdateRefusal && error.qualifier !== null
        ? `${error.code}-${error.qualifier}`
        : error.code;
    return [narrowed, error.code].find((word) => MACHINE_WORD.test(word));
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    SYSTEM_ERROR_CODE.test(error.code) &&
    'syscall' in error &&
    typeof error.syscall === 'string'
  )
    return error.code.toLowerCase();
  return undefined;
}

/**
 * The code of the failure an installer ended on: the innermost one stated along its causes, so a
 * full disk under a refusal of the installer's own reads `enospc`. Only a code this package
 * names (`CodedError`) or one the operating system does (`ENOSPC`, with its `syscall`) counts:
 * both are identifiers, where a `code` any other error carries may be anything. The causes are
 * followed one way, through `cause` and the first member of an `AggregateError`, so the answer
 * does not depend on the order parallel work failed in.
 */
export function installFailureCodeOf(error: unknown): string | undefined {
  let code: string | undefined;
  const seen = new Set<unknown>();
  for (let current = error; current instanceof Error && !seen.has(current); ) {
    seen.add(current);
    code = statedCode(current) ?? code;
    current =
      current.cause !== undefined
        ? current.cause
        : current instanceof AggregateError
          ? current.errors[0]
          : undefined;
  }
  return code;
}

/**
 * The code a failed installer named, from its diagnostics: the last line, when it is the
 * installer's own code line. An installer of a version that names none, and one whose failure
 * has no code, answer without one.
 */
export function installFailureCode(diagnostics: string): string | undefined {
  const last = diagnostics.trimEnd().split('\n').at(-1) ?? '';
  if (!last.startsWith(INSTALL_FAILURE_CODE_LINE)) return undefined;
  const code = last.slice(INSTALL_FAILURE_CODE_LINE.length);
  return MACHINE_WORD.test(code) ? code : undefined;
}

/** The complete protocol stream must be one DTO; diagnostics have their own fd. */
export function readNodeUpdateInstallFailure(
  stdout: Uint8Array,
  stderr: Uint8Array,
): NodeUpdateInstallFailed {
  const terminal = NodeUpdateFailedInstallSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout)),
  );
  const diagnostics = new TextDecoder().decode(stderr);
  return new NodeUpdateInstallFailed(
    terminal.selfVerification,
    new Error(diagnostics),
    installFailureCode(diagnostics),
  );
}
