import { z } from 'zod';
import { CodedError } from '../../../../src/coded-error.ts';

/**
 * Every reason a node update stops that this package names itself. The code is the only
 * thing the update protocol branches on; the text a caller outside the process sees is
 * derived from it (`nodeUpdateRefusalDetail`), so rewording an operator message changes
 * neither what a result reports nor which failures a result reports at all.
 */
const NodeUpdateRefusalCodeSchema = z.enum([
  'authority-candidate-mismatch',
  'authority-revision-behind',
  'authority-unbound',
  'build-runtime-unavailable',
  'cancellation-request-failed',
  'candidate-install-failed',
  'candidate-export-mismatch',
  'candidate-package-failed',
  'candidate-plane-mismatch',
  'candidate-read-failed',
  'candidate-self-verification-failed',
  'candidate-version-mismatch',
  'channel-missing',
  'command-conflict',
  'command-path-missing',
  'held-before-switch',
  'installed-version-unavailable',
  'installer-version-mismatch',
  'operation-timeout',
  'operator-cancelled',
  'previous-writers-alive',
  'previous-writers-unmeasurable',
  'replica-refused',
  'resident-generation-mismatch',
  'resident-owner-unavailable',
  'resident-platform-unsupported',
  'resident-reader-exited',
  'resident-reader-not-ready',
  'resident-reader-unproved',
  'rsync-unavailable',
  'scheduler-activation-proof-failed',
  'scheduler-bootstrap-failed',
  'scheduler-file-conflict',
  'scheduler-launchd-read-unavailable',
  'scheduler-loaded-job-conflict',
  'scheduler-path-unavailable',
  'scheduler-rollback-conflict',
  'source-chain-limit',
  'source-identity-changed',
  'source-missing',
  'source-read-failed',
  'source-transfer-failed',
  'source-verification',
  'ssh-authentication',
  'ssh-host-key',
  'ssh-unavailable',
  'ssh-unreachable',
  'terminal-receipt-write-failed',
  'traffic-switch-failed',
  'transfer-budget-exceeded',
  'transfer-output-limit',
  'transfer-timeout',
]);
export type NodeUpdateRefusalCode = z.infer<typeof NodeUpdateRefusalCodeSchema>;

const MACHINE_QUALIFIER = /^[a-z0-9-]+$/;

/** The text a result carries for a refusal: the code, and the machine qualifier when there is one. */
export function nodeUpdateRefusalDetail(
  code: NodeUpdateRefusalCode,
  qualifier?: string,
): string {
  return qualifier === undefined
    ? `node-update-${code}`
    : `node-update-${code}: ${qualifier}`;
}

/**
 * A node update that stopped for a named reason.
 *
 * `qualifier` is a machine word that narrows the code (the status a verification returned);
 * it is part of the result text. `note` is operator prose for the log: it never leaves the
 * process, and a refusal that carries one reports no code-specific detail at all. The
 * underlying failure rides along as `cause`.
 */
export class NodeUpdateRefusal extends CodedError<NodeUpdateRefusalCode> {
  readonly qualifier: string | null;
  readonly note: string | null;

  constructor(
    code: NodeUpdateRefusalCode,
    options: { qualifier?: string; note?: string; cause?: unknown } = {},
  ) {
    super(
      code,
      [nodeUpdateRefusalDetail(code, options.qualifier), options.note]
        .filter((part) => part !== undefined)
        .join(': '),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.qualifier = options.qualifier ?? null;
    this.note = options.note ?? null;
  }

  /** The text safe to put in a result, or `null` when the refusal carries operator-only prose. */
  externalDetail(): string | null {
    if (this.note !== null) return null;
    if (this.qualifier !== null && !MACHINE_QUALIFIER.test(this.qualifier)) return null;
    return nodeUpdateRefusalDetail(this.code, this.qualifier ?? undefined);
  }
}
