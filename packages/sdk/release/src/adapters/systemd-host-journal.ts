import path from 'node:path';
import { overranCommandBound } from '../../../src/command-error.ts';
import { ServiceUnitSchema } from '../contract/primitives.ts';
import { STANDBY_UNIT_SUFFIX } from '../contract/reserved-names.ts';
import {
  isJournalctlEmptyNamespaceExit,
  isJournalctlNoMatchExit,
  journalCursorOf,
} from '../foreign-text/journalctl.ts';
import { managedLogNamespace } from '../supervisor/systemd-boot-binding.ts';
import { hostCapture, hostRun, type SystemdHostRuntime } from './systemd-host-runtime.ts';

const JOURNAL_BOOTSTRAP_IDENTIFIER = 'stitchdevkit-journal-bootstrap';
const JOURNAL_BOOTSTRAP_MESSAGE = 'managed journal cursor boundary';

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

function exactManagedJournalReadBinding(unit: string, namespace: string) {
  const exactUnit = ServiceUnitSchema.parse(unit);
  const canonicalUnit =
    exactUnit.endsWith(STANDBY_UNIT_SUFFIX) &&
    exactUnit.length > STANDBY_UNIT_SUFFIX.length
      ? `${exactUnit.slice(0, -STANDBY_UNIT_SUFFIX.length)}.service`
      : exactUnit;
  const exact = exactManagedJournalBinding(canonicalUnit, namespace);
  return { unit: exactUnit, namespace: exact.namespace };
}

/** The most entries one page asks for; a page over the capture budget asks for half. */
const JOURNAL_PAGE_ENTRIES = 1_000;
/** The most a window may hold in all: past it the reading refuses rather than run on. */
const JOURNAL_WINDOW_MAX_BYTES = 256 * 1_048_576;

/** A visitor of a journal window, page by page; `true` ends the reading there. */
export type JournalPageVisitor = (page: string) => boolean | undefined;

/**
 * The page's text and the cursor journalctl printed after it. Only the last line is read as the
 * cursor: a line the application wrote that looks like one is part of the text above it.
 */
function splitJournalPage(stdout: string): { text: string; cursor: string | null } {
  const body = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  const last = body.lastIndexOf('\n');
  const cursor = journalCursorOf(body.slice(last + 1));
  if (cursor === null) return { text: stdout, cursor: null };
  return { text: last < 0 ? '' : body.slice(0, last + 1), cursor };
}

/**
 * Read the unit's journal after `cursor`, up to the moment the reading began, one page of entries
 * at a time, and hand each page to `visit` until it answers `true` or the window ends. A page is
 * whole entries, so a line is never cut between two pages. An application that logs more than one
 * command may print is read in as many pages as it takes; a lost cursor refuses.
 *
 * The first entry is asked for on its own, from the cursor and not after it. The cursor is the end of
 * the whole namespace and often no entry of the unit, and `--after-cursor` with `--unit` then drops
 * the unit's first entry before systemd 254 (measured on systemd 252: of six lines written after
 * such a cursor it showed five; systemd 259 shows six). From the cursor on, both show every one, the
 * cursor's own entry included when it is the unit's, which is not new. Every later page starts
 * after an entry of the unit, where `--after-cursor` loses nothing.
 */
export async function scanJournalSince(
  runtime: SystemdHostRuntime,
  unit: string,
  namespace: string,
  cursor: string,
  visit: JournalPageVisitor,
): Promise<void> {
  const exact = exactManagedJournalReadBinding(unit, namespace);
  const until = `--until=@${Math.ceil(Date.now() / 1000)}`;
  let from: readonly [string, string] = ['--cursor', cursor];
  let entries = 1;
  let read = 0;
  for (;;) {
    const result = await runtime
      .capture(
        hostCapture('journalctl', [
          `--namespace=${exact.namespace}`,
          '--unit',
          exact.unit,
          '--quiet',
          '--no-pager',
          '--output=cat',
          '--show-cursor',
          `--lines=+${entries}`,
          until,
          ...from,
        ]),
      )
      .catch((error: unknown) => {
        if (entries > 1 && overranCommandBound(error, 'output-budget')) return null;
        throw error;
      });
    if (result === null) {
      entries = Math.ceil(entries / 2);
      continue;
    }
    if (result.exitCode !== 0) {
      if (isJournalctlNoMatchExit(result)) return;
      throw new Error(
        `Managed journal cursor was lost: ${result.stderr.trim() || `journalctl exited ${result.exitCode}`}`,
      );
    }
    const page = splitJournalPage(result.stdout);
    const known = page.cursor === from[1];
    if (page.text !== '' && !known) {
      read += Buffer.byteLength(page.text);
      if (read > JOURNAL_WINDOW_MAX_BYTES)
        throw new Error('Managed journal verification window exceeds 256 MiB');
      if (visit(page.text) === true) return;
    }
    /* No entries, or none past the last page: the window has been read to its end. */
    const first = from[0] === '--cursor';
    if (page.text === '' || page.cursor === null || (known && !first)) return;
    from = ['--after-cursor', page.cursor];
    if (first) entries = JOURNAL_PAGE_ENTRIES;
  }
}
