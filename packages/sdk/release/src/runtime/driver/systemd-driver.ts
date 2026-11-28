import { ambientEnvironmentWith, type runFiniteCommand } from '../../../../src/index.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import { readSystemdJournalLog } from '../logs/journal-logs.ts';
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
export function createSystemdRuntimeAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: typeof runFiniteCommand;
  systemctl?: string;
  /** Where `journalctl` is, for a test with no journal underneath it. */
  journalctl?: string;
  /** Which package installed a unit file; absent on a node without a package database. */
  packageOwner?: PlatformPackageOwner;
  /** The PM2 homes this node enumerates, so their `pm2 startup` unit is recognised. */
  pm2Homes?: readonly string[];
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
        ...(input.pm2Homes ? { pm2Homes: input.pm2Homes } : {}),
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
   * `err` would mean inventing a split systemd does not make. The refusal of an
   * invented `combined` on pm2 and the offer of a real one here are the same rule
   * read from opposite ends — the node says what the source is, not what a panel
   * would find convenient.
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
    return readSystemdJournalLog({
      query: {
        command: input.command,
        ...(input.journalctl ? { journalctl: input.journalctl } : {}),
        domainArgs: args(request.target, []),
        unit: request.target.unit,
        signal: request.signal,
      },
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
    start: async (target, signal) =>
      assertRuntimeManagerCommandSucceeded(
        await input.command({
          argv: [
            input.systemctl ?? '/usr/bin/systemctl',
            ...args(target, ['start', target.unit]),
          ],
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
          signal,
        }),
      ),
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
