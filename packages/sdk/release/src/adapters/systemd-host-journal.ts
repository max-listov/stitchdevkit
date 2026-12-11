import path from 'node:path';
import { ServiceUnitSchema } from '../contract/primitives.ts';
import {
  isJournalctlEmptyNamespaceExit,
  journalCursorOf,
} from '../foreign-text/journalctl.ts';
import { managedLogNamespace } from '../supervisor/systemd-boot-binding.ts';
import { hostCapture, hostRun, type SystemdHostRuntime } from './systemd-host-runtime.ts';

const JOURNAL_BOOTSTRAP_IDENTIFIER = 'stitchdevkit-journal-bootstrap';
const JOURNAL_BOOTSTRAP_MESSAGE = 'managed journal cursor boundary';
const JOURNAL_WINDOW_MAX_BYTES = 1_048_576;

function exactManagedJournalBinding(unit: string, namespace: string) {
  const exactUnit = ServiceUnitSchema.parse(unit);
  const exactNamespace = managedLogNamespace(exactUnit);
  if (namespace !== exactNamespace) {
    throw new Error(`Managed journal namespace does not match its unit: ${exactUnit}`);
  }
  return { unit: exactUnit, namespace: exactNamespace };
}

function journalCursor(stdout: string): string | null {
  for (const line of stdout.split('\n')) {
    const cursor = journalCursorOf(line);
    if (cursor !== null) return cursor;
  }
  return null;
}

/** Where journald reads the policy of one log namespace from. */
export function journalPolicyDestination(
  runtime: SystemdHostRuntime,
  namespace: string,
): string {
  return path.join(
    runtime.systemdRoot,
    `journald@${namespace}.conf.d`,
    'stitchdevkit.conf',
  );
}

export async function restartJournalNamespace(
  runtime: SystemdHostRuntime,
  namespace: string,
): Promise<void> {
  await runtime.run(
    hostRun('systemctl', ['restart', `systemd-journald@${namespace}.service`]),
  );
}

export async function journalNamespaceActive(
  runtime: SystemdHostRuntime,
  namespace: string,
): Promise<boolean> {
  const outcome = await runtime.capture(
    hostCapture('systemctl', ['is-active', `systemd-journald@${namespace}.service`]),
  );
  return outcome.exitCode === 0 && outcome.stdout.trim() === 'active';
}

async function queryJournalCursor(
  runtime: SystemdHostRuntime,
  args: string[],
  lines: 0 | 1 = 0,
  options?: { readonly allowUncreatedNamespace?: boolean },
): Promise<string | null> {
  const result = await runtime.capture(
    hostCapture('journalctl', [
      ...args,
      '--no-pager',
      '--show-cursor',
      `--lines=${lines}`,
    ]),
  );
  if (result.exitCode !== 0) {
    if (options?.allowUncreatedNamespace && isJournalctlEmptyNamespaceExit(result)) {
      return null;
    }
    throw new Error('Managed journal cursor is unavailable');
  }
  return journalCursor(result.stdout);
}

async function bootstrapJournalCursor(
  runtime: SystemdHostRuntime,
  namespace: string,
): Promise<string> {
  const bootstrapUnit = `${JOURNAL_BOOTSTRAP_IDENTIFIER}-${namespace}.service`;
  await runtime.run(
    hostRun('systemd-run', [
      '--quiet',
      '--collect',
      '--wait',
      '--property=Type=oneshot',
      `--property=LogNamespace=${namespace}`,
      '--property=StandardOutput=journal',
      '--property=StandardError=journal',
      `--property=SyslogIdentifier=${JOURNAL_BOOTSTRAP_IDENTIFIER}`,
      '--unit',
      bootstrapUnit,
      '/usr/bin/printf',
      '%s\\n',
      JOURNAL_BOOTSTRAP_MESSAGE,
    ]),
  );
  await runtime.run(hostRun('journalctl', [`--namespace=${namespace}`, '--sync']));
  const cursor = await queryJournalCursor(
    runtime,
    [
      `--namespace=${namespace}`,
      '--unit',
      bootstrapUnit,
      '--identifier',
      JOURNAL_BOOTSTRAP_IDENTIFIER,
    ],
    1,
  );
  if (!cursor) throw new Error('Managed journal cursor bootstrap failed');
  return cursor;
}

/** The cursor at the end of a managed namespace, bootstrapping the namespace when it is empty. */
export async function captureJournalCursor(
  runtime: SystemdHostRuntime,
  unit: string,
  namespace: string,
): Promise<string> {
  const exact = exactManagedJournalBinding(unit, namespace);
  const namespaceCursor = await queryJournalCursor(
    runtime,
    [`--namespace=${exact.namespace}`],
    0,
    { allowUncreatedNamespace: true },
  );
  return namespaceCursor ?? (await bootstrapJournalCursor(runtime, exact.namespace));
}

/** The unit's journal text after `cursor`; a lost cursor or an oversized window refuses. */
export async function readJournalSince(
  runtime: SystemdHostRuntime,
  unit: string,
  namespace: string,
  cursor: string,
): Promise<string> {
  const exact = exactManagedJournalBinding(unit, namespace);
  const result = await runtime.capture(
    hostCapture('journalctl', [
      `--namespace=${exact.namespace}`,
      '--unit',
      exact.unit,
      '--no-pager',
      '--output=cat',
      '--after-cursor',
      cursor,
    ]),
  );
  if (result.exitCode !== 0) throw new Error('Managed journal cursor was lost');
  if (Buffer.byteLength(result.stdout) > JOURNAL_WINDOW_MAX_BYTES) {
    throw new Error('Managed journal verification window exceeds 1 MiB');
  }
  return result.stdout;
}
