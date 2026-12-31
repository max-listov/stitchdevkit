import {
  ambientEnvironmentWith,
  type runFiniteCommand,
} from '../../../../src/command.ts';
import { startSystemdUnit } from '../../adapters/systemd-unit-start.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { parseProperties, scalarProperty } from '../../foreign-text/systemctl.ts';
import { journalLogSource } from '../../log-follow/source.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import { readSystemdJournalLog } from '../logs/journal-logs.ts';
import { readTargetFileLog } from '../logs/target-logs.ts';
import { RuntimeTargetLogSliceSchema } from '../owner/owner-outcomes.ts';
import type {
  ObservedTargetListing,
  ObservedTargetSighting,
} from '../target/observed-targets.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import {
  createDelegatedManagerAdapter,
  type ManagerObservation,
} from './manager-adapter.ts';
import { assertRuntimeManagerCommandSucceeded } from './manager-command.ts';
import type { PlatformPackageOwner } from './platform-ownership.ts';
import { startedAtFromTimestamp } from './start-time.ts';
import { withPackageOwners } from './systemd-ownership.ts';

type SystemdTarget = Extract<RuntimeTarget, { kind: 'systemd' }>;

const FILE_STANDARD_OUTPUT_MODES = new Set(['append', 'file', 'truncate']);
/**
 * The `StandardOutput=` values whose lines reach the unit's journal: `kmsg` writes to the kernel
 * log "in addition to the journal" (systemd.exec(5)). Every other value sends them somewhere
 * `journalctl -u` does not read (`null`, `tty`, `socket`, `fd:`, `inherit`), so an empty journal
 * there says nothing about the process and is refused, not shown.
 */
const JOURNAL_STANDARD_OUTPUT_MODES = new Set([
  'journal',
  'journal+console',
  'kmsg',
  'kmsg+console',
]);
const STANDARD_OUTPUT_FILE_PREFIXES: readonly string[] = [
  'append:',
  'file:',
  'truncate:',
];

function parseInlineStandardOutputFilePath(standardOutput: string): string | null {
  for (const prefix of STANDARD_OUTPUT_FILE_PREFIXES) {
    if (standardOutput.startsWith(prefix)) {
      const target = standardOutput.slice(prefix.length).trim();
      if (target.startsWith('/') && !/[\0\r\n]/.test(target)) return target;
      return null;
    }
  }
  return null;
}

function unescapeSystemdPath(raw: string): string | null {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  let index = 0;
  while (index < raw.length) {
    const ch = raw[index];
    if (ch === undefined) break;
    if (ch === '%') {
      if (raw[index + 1] !== '%') return null;
      bytes.push(0x25);
      index += 2;
      continue;
    }
    if (ch === '\\' && index + 1 < raw.length) {
      const next = raw[index + 1];
      if (next === 'x' && index + 3 < raw.length) {
        const hex = raw.slice(index + 2, index + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(Number.parseInt(hex, 16));
          index += 4;
          continue;
        }
      }
      const simpleEscape: Record<string, number> = {
        '\\': 0x5c,
        '"': 0x22,
        "'": 0x27,
        s: 0x20,
        t: 0x09,
        n: 0x0a,
        r: 0x0d,
      };
      if (next !== undefined && next in simpleEscape) {
        const escaped = simpleEscape[next];
        if (escaped !== undefined) bytes.push(escaped);
        index += 2;
        continue;
      }
    }
    const codePoint = raw.codePointAt(index);
    if (codePoint === undefined) break;
    const glyph = String.fromCodePoint(codePoint);
    for (const byte of encoder.encode(glyph)) {
      bytes.push(byte);
    }
    index += glyph.length;
  }
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(
    new Uint8Array(bytes),
  );
  if (!decoded.startsWith('/') || /[\0\r\n]/.test(decoded)) return null;
  return decoded;
}

function joinSystemdUnitLines(unitCat: string): string[] {
  const lines: string[] = [];
  let pending: string | null = null;
  for (const rawLine of unitCat.split(/\r?\n/)) {
    const trimmedStart = rawLine.trimStart();
    if (trimmedStart.startsWith('#') || trimmedStart.startsWith(';')) continue;
    const combined: string = pending === null ? rawLine : `${pending} ${rawLine}`;
    if (combined.endsWith('\\')) {
      pending = combined.slice(0, -1);
    } else {
      lines.push(combined);
      pending = null;
    }
  }
  if (pending !== null) lines.push(pending);
  return lines;
}

function extractCatStandardOutputFilePath(unitCat: string): string | null {
  let section: string | null = null;
  let effective: string | null = null;
  for (const line of joinSystemdUnitLines(unitCat)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim();
      continue;
    }
    if (section !== 'Service') continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    if (key !== 'StandardOutput') continue;
    effective = trimmed.slice(separator + 1).trim();
  }
  if (!effective) return null;
  for (const prefix of STANDARD_OUTPUT_FILE_PREFIXES) {
    if (effective.startsWith(prefix)) {
      return unescapeSystemdPath(effective.slice(prefix.length).trim());
    }
  }
  return null;
}

type StandardOutputResolution =
  | { kind: 'journal' }
  | { kind: 'file'; path: string }
  | { kind: 'unsupported'; reason: string };

async function resolveStandardOutputTarget(input: {
  command: typeof runFiniteCommand;
  systemctl: string;
  domainArgs: string[];
  unit: string;
  standardOutput: string | undefined;
  signal: AbortSignal;
}): Promise<StandardOutputResolution> {
  const value = input.standardOutput;
  if (!value)
    return {
      kind: 'unsupported',
      reason:
        'systemd did not report the unit StandardOutput; where its lines go is unknown',
    };
  if (STANDARD_OUTPUT_FILE_PREFIXES.some((prefix) => value.startsWith(prefix))) {
    const inlinePath = parseInlineStandardOutputFilePath(value);
    if (inlinePath !== null) return { kind: 'file', path: inlinePath };
    return {
      kind: 'unsupported',
      reason: `systemd unit StandardOutput=${value} does not specify an absolute log file path`,
    };
  }
  if (JOURNAL_STANDARD_OUTPUT_MODES.has(value)) return { kind: 'journal' };
  if (!FILE_STANDARD_OUTPUT_MODES.has(value))
    return {
      kind: 'unsupported',
      reason: `systemd unit StandardOutput=${value} does not write to the journal or a file DevKit can read`,
    };
  const cat = await input.command({
    argv: [input.systemctl, ...input.domainArgs, 'cat', input.unit, '--no-pager'],
    environment: ambientEnvironmentWith({ LC_ALL: 'C', TZ: 'UTC' }),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
    signal: input.signal,
  });
  if (cat.exitCode !== 0) {
    return {
      kind: 'unsupported',
      reason: `systemd file log path for StandardOutput=${value} is unavailable: ${
        hostOutputText(cat, 'stderr').trim().slice(0, 160) || 'systemctl cat failed'
      }`,
    };
  }
  const filePath = extractCatStandardOutputFilePath(hostOutputText(cat, 'stdout'));
  if (filePath === null) {
    return {
      kind: 'unsupported',
      reason: `systemd unit reports StandardOutput=${value} but systemctl cat yielded no absolute log file path`,
    };
  }
  return { kind: 'file', path: filePath };
}

export function createSystemdRuntimeAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: typeof runFiniteCommand;
  systemctl?: string;
  /** Where `journalctl` is, for a test with no journal underneath it. */
  journalctl?: string;
  /** Which package installed a unit file; absent on a node without a package database. */
  packageOwner?: PlatformPackageOwner;
}): RuntimeTargetAdapter<SystemdTarget> {
  const args = (target: SystemdTarget, tail: string[]) => [
    ...(target.domain === 'system'
      ? ['--system']
      : [`--machine=${target.osUid}@.host`, '--user']),
    ...tail,
  ];
  /*
   * What systemd itself is holding, asked without a name.
   *
   * `--all` on purpose: a unit that is loaded and not running is still an address
   * a person can act on, and leaving it out would answer a narrower question than
   * the one asked. The domain is the system manager: a user manager needs a uid
   * this listing has not been given, and inventing one would name a unit in a
   * place nobody asked about.
   */
  const listObserved = async (signal: AbortSignal): Promise<ObservedTargetListing> => {
    const result = await input.command({
      argv: [
        input.systemctl ?? '/usr/bin/systemctl',
        '--system',
        'list-units',
        '--type=service',
        '--all',
        '--no-legend',
        '--plain',
        '--no-pager',
      ],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
    if (result.exitCode !== 0)
      return {
        status: 'unavailable',
        reason:
          hostOutputText(result, 'stderr').trim() || 'systemctl could not list units',
      };
    const targets: ObservedTargetSighting[] = [];
    for (const line of hostOutputText(result, 'stdout').split('\n')) {
      const [unit, load, active, , ...description] = line.trim().split(/\s+/);
      if (!unit?.endsWith('.service') || !active) continue;
      /*
       * A name another unit orders itself after, with nothing installed behind it:
       * measured on a live node, 28 of 208 rows were `not-found inactive` —
       * `firewalld`, `NetworkManager`, `sshd` on a machine that has none of them.
       * There is no process, no file and no log, so there is no target and no
       * owner to find. One that is active or failed without a file is kept.
       */
      if (load === 'not-found' && active === 'inactive') continue;
      targets.push({
        identity: unit,
        status: active === 'active' ? 'running' : 'stopped',
        detail: description.join(' ') || undefined,
        target: { kind: 'systemd', domain: 'system', osUid: null, unit },
      });
    }
    return {
      status: 'listed',
      targets: await withPackageOwners({
        command: input.command,
        ...(input.systemctl ? { systemctl: input.systemctl } : {}),
        owner: input.packageOwner,
        targets,
        signal,
      }),
    };
  };
  const observe = async (
    target: SystemdTarget,
    signal: AbortSignal,
  ): Promise<ManagerObservation> => {
    const result = await input.command({
      /*
       * Read by name, not by position. `--value` prints the values in systemd's
       * own order and not in the order they were asked for: measured on a live
       * unit, `--property=ActiveState,InvocationID,MainPID --value` answered
       * MainPID first, so this adapter read a pid where it expected a state and
       * reported every running unit as stopped. The failure was silent and in the
       * safe-looking direction, which is why it survived: a panel showed a unit
       * that was serving as not running, and nothing refused.
       */
      argv: [
        input.systemctl ?? '/usr/bin/systemctl',
        ...args(target, [
          'show',
          target.unit,
          '--property=ActiveState,InvocationID,MainPID,ExecMainStartTimestamp,ActiveEnterTimestamp',
        ]),
      ],
      environment: ambientEnvironmentWith({ LC_ALL: 'C', TZ: 'UTC' }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
    if (result.exitCode !== 0)
      return {
        status: 'unknown',
        reason:
          hostOutputText(result, 'stderr').trim() || 'systemd target is unavailable',
      };
    const properties = new Map(
      hostOutputText(result, 'stdout')
        .trim()
        .split(/\r?\n/)
        .map((line) => {
          const at = line.indexOf('=');
          return at === -1 ? ['', ''] : [line.slice(0, at), line.slice(at + 1)];
        }),
    );
    const active = properties.get('ActiveState');
    const invocation = properties.get('InvocationID');
    const pid = properties.get('MainPID');
    return active === 'active' && invocation
      ? {
          status: 'running',
          startToken: `${pid ?? '0'}:${invocation}`,
          invocation,
          startedAt: startedAtFromTimestamp(
            properties.get(
              target.unit.endsWith('.socket')
                ? 'ActiveEnterTimestamp'
                : 'ExecMainStartTimestamp',
            ),
          ),
        }
      : { status: 'stopped' };
  };
  /**
   * A unit's journal, read with the journal's own cursor.
   *
   * One channel, not two: journald records a unit's stdout and stderr interleaved
   * and distinguishes them by priority rather than by stream, so offering `out` and
   * `err` would mean inventing a split systemd does not make — the node says what
   * the source is, not what a panel would find convenient.
   */
  const readLog: RuntimeTargetAdapter<SystemdTarget>['readLog'] = async (request) => {
    if (request.stream !== 'combined') {
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'unsupported',
        stream: request.stream,
        reason:
          'a systemd unit has one journal, not two streams; read the combined channel',
        availableStreams: ['combined'],
      });
    }
    const config = await input.command({
      argv: [
        input.systemctl ?? '/usr/bin/systemctl',
        ...args(request.target, [
          'show',
          request.target.unit,
          '--property=LogNamespace,StandardOutput',
        ]),
      ],
      environment: ambientEnvironmentWith({ LC_ALL: 'C', TZ: 'UTC' }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal: request.signal,
    });
    if (config.exitCode !== 0) {
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'unsupported',
        stream: request.stream,
        reason: `systemd log configuration is unavailable: ${
          hostOutputText(config, 'stderr').trim().slice(0, 160) || 'systemctl show failed'
        }`,
      });
    }
    const properties = parseProperties(hostOutputText(config, 'stdout'));
    const outputTarget = await resolveStandardOutputTarget({
      command: input.command,
      systemctl: input.systemctl ?? '/usr/bin/systemctl',
      domainArgs: args(request.target, []),
      unit: request.target.unit,
      standardOutput: scalarProperty(properties, 'StandardOutput')?.trim(),
      signal: request.signal,
    });
    if (outputTarget.kind === 'unsupported') {
      return RuntimeTargetLogSliceSchema.parse({
        schema: 'runtime-target-log-slice/v1',
        status: 'unsupported',
        stream: request.stream,
        reason: outputTarget.reason,
      });
    }
    if (outputTarget.kind === 'file') {
      request.onSource?.({ files: [outputTarget.path], commands: [] });
      return readTargetFileLog({
        file: outputTarget.path,
        stream: 'combined',
        ...(request.after === undefined ? { from: 'end' } : { after: request.after }),
        maxBytes: request.maxBytes,
        maxLines: request.maxLines,
        ...(request.secrets === undefined ? {} : { secrets: request.secrets }),
        ...(request.declaredSecretNames === undefined
          ? {}
          : { declaredSecretNames: request.declaredSecretNames }),
      });
    }
    const logNamespace = scalarProperty(properties, 'LogNamespace')?.trim();
    const journal = {
      ...(input.journalctl ? { journalctl: input.journalctl } : {}),
      domainArgs: args(request.target, []),
      unit: request.target.unit,
      ...(logNamespace ? { namespace: logNamespace } : {}),
    };
    request.onSource?.(journalLogSource(journal));
    return readSystemdJournalLog({
      query: { command: input.command, ...journal, signal: request.signal },
      ...(request.after === undefined ? {} : { after: request.after }),
      maxBytes: request.maxBytes,
      maxLines: request.maxLines,
      ...(request.secrets === undefined ? {} : { secrets: request.secrets }),
      ...(request.declaredSecretNames === undefined
        ? {}
        : { declaredSecretNames: request.declaredSecretNames }),
    });
  };
  return createDelegatedManagerAdapter({
    nodeId: input.nodeId,
    bootId: input.bootId,
    identity: (target) =>
      `systemd:${target.domain}:${target.osUid ?? '-'}:${target.unit}`,
    readLog,
    observe,
    listObserved,
    /* A unit that fell into its start limit is forgotten first (`startSystemdUnit`). */
    start: async (target, signal) => {
      const systemctl = async (tail: readonly string[]) => {
        const outcome = await input.command({
          argv: [input.systemctl ?? '/usr/bin/systemctl', ...args(target, [...tail])],
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
          signal,
        });
        assertRuntimeManagerCommandSucceeded(outcome);
        return hostOutputText(outcome, 'stdout');
      };
      await startSystemdUnit(target.unit, {
        query: systemctl,
        run: async (tail) => {
          await systemctl(tail);
        },
      });
    },
    stop: async (target, signal) =>
      assertRuntimeManagerCommandSucceeded(
        await input.command({
          argv: [
            input.systemctl ?? '/usr/bin/systemctl',
            ...args(target, ['stop', target.unit]),
          ],
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
          signal,
        }),
      ),
  });
}
