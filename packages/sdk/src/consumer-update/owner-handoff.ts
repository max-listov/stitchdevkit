import path from 'node:path';
import { ambientEnvironmentWithoutInspector, runFiniteCommand } from '../command.ts';

/**
 * An apply belongs to the installed owning command, `devkit consumer-update`, which measures that the
 * consumer is quiet, asks the issuer for authority over Wire and launches the owner worker. The
 * standalone updater cannot do those, so when it is asked to apply it passes the request on instead of
 * refusing and printing the command for a person to retype. The owning command runs in the updater's
 * own process group with the updater's own streams: its progress is seen as it happens, a Ctrl-C at
 * the terminal reaches it, and its exit code is the updater's.
 */
export interface OwnerHandoffRequest {
  consumerRoot: string;
  /** The Wire node the operator wrote beside the origin profile as issuer; absent, the owning command uses its own node. */
  issuerNode: string | null;
  align: boolean;
  /** The exact release asked for (`vX.Y.Z`), or null for what the machine's origin serves. */
  tag: string | null;
  /** An ownership declaration file of a first adoption. */
  installFile: string | null;
  /** Whether the updater was asked for one JSON answer; the owning command is then asked for the same. */
  json: boolean;
}

/** The arguments the owning command receives for a request. */
export function ownerHandoffArguments(request: OwnerHandoffRequest): string[] {
  return [
    'consumer-update',
    path.resolve(request.consumerRoot),
    ...(request.issuerNode ? ['--issuer', request.issuerNode] : []),
    ...(request.align ? ['--align'] : []),
    ...(request.tag ? ['--version', request.tag.replace(/^v/, '')] : []),
    ...(request.installFile ? ['--install', path.resolve(request.installFile)] : []),
    ...(request.json ? ['--json'] : []),
  ];
}

export type OwnerHandoffOutcome =
  | { status: 'no-owning-command' }
  | { status: 'handed-off'; exitCode: number };

/** An update waits for the consumer to be quiet and for the owner worker; the bound is a runaway's, not a pace. */
const HANDOFF_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Runs the owning command for a request and returns its exit code, or says there is none installed on
 * this machine. The command is found by name on `PATH`: the installer owns the name, so a foreign
 * executable of that name is the installer's refusal to make, not this one's.
 */
export async function handOffApplyToOwningCommand(
  request: OwnerHandoffRequest,
  options: { which?: (name: string) => string | null } = {},
): Promise<OwnerHandoffOutcome> {
  const executable = (options.which ?? Bun.which)('devkit');
  if (!executable) return { status: 'no-owning-command' };
  const answered = await runFiniteCommand({
    argv: [executable, ...ownerHandoffArguments(request)],
    environment: ambientEnvironmentWithoutInspector(),
    group: 'caller',
    output: 'inherit',
    timeoutMs: HANDOFF_TIMEOUT_MS,
  });
  return { status: 'handed-off', exitCode: answered.exitCode ?? 1 };
}
