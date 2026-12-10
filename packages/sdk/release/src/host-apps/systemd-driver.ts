import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { startSystemdUnit } from '../adapters/systemd-unit-start.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { journalCursorOf } from '../foreign-text/journalctl.ts';
import {
  parseProperties,
  parsePropertyRecords,
  scalarProperty,
} from '../foreign-text/systemctl.ts';
import { verifyInstalledNodeRuntimeLauncher } from '../runtime/node-runtime-store.ts';
import type { HostAppsDriver, HostAppsSystemdObservation } from './driver-contract.ts';
import { TIMER_OBSERVATION_PROPERTIES, timerObservation } from './scheduled-row.ts';
import {
  nullableInteger,
  SYSTEMD_OBSERVATION_PROPERTIES,
  systemdDurationUsec,
  systemdEffectiveBindingMatches,
  systemdManagedPolicyMatches,
  systemdObservation,
} from './systemd-observation.ts';

async function verifyBootLauncher(input: {
  unit: string;
  executable: string;
  launcherSha256?: string;
}): Promise<boolean> {
  if (input.launcherSha256 === undefined) return true;
  // tolerates: a missing, symlinked, or tampered node runtime launcher; the boot proof is then false, the refusing answer.
  return verifyInstalledNodeRuntimeLauncher({
    executable: input.executable,
    expectedSha256: input.launcherSha256,
    subject: input.unit,
  })
    .then(() => true)
    .catch(() => false);
}

export function createDefaultHostAppsDriver(
  input: { capture?: StageCapture } = {},
): HostAppsDriver {
  const capture = input.capture ?? runStageCommand;
  return {
    async observeTimer(timer, options = {}) {
      const result = await capture({
        command: 'systemctl',
        /* `unix`: a realtime instant as `@<seconds>`, not in the node's locale and zone. */
        args: [
          'show',
          timer,
          '--no-pager',
          '--timestamp=unix',
          ...TIMER_OBSERVATION_PROPERTIES.map((name) => `--property=${name}`),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd timer observation failed', { cause: result });
      return timerObservation(timer, parseProperties(result.stdout));
    },
    async observe(unit, options = {}) {
      const result = await capture({
        command: 'systemctl',
        args: [
          'show',
          unit,
          '--no-pager',
          '--timestamp=unix',
          ...SYSTEMD_OBSERVATION_PROPERTIES.map((name) => `--property=${name}`),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd observation failed', { cause: result });
      return systemdObservation(unit, parseProperties(result.stdout));
    },
    async observeMany(units, options = {}) {
      const requested = [...new Set(units)].sort();
      if (requested.length === 0) return new Map();
      const result = await capture({
        command: 'systemctl',
        args: [
          'show',
          ...requested,
          '--no-pager',
          '--timestamp=unix',
          ...SYSTEMD_OBSERVATION_PROPERTIES.map((name) => `--property=${name}`),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd batch observation failed', { cause: result });
      const observed = new Map<string, HostAppsSystemdObservation>();
      for (const fields of parsePropertyRecords(result.stdout)) {
        const unit = scalarProperty(fields, 'Id');
        if (!unit || !requested.includes(unit)) {
          throw new Error('systemd batch returned an undeclared unit');
        }
        observed.set(unit, systemdObservation(unit, fields));
      }
      if (observed.size !== requested.length) {
        throw new Error('systemd batch omitted a declared unit');
      }
      return observed;
    },
    async restart(unit, options = {}) {
      const result = await capture({
        command: 'systemctl',
        args: ['restart', unit],
        cwd: '/',
        pathPolicy: 'bounded-system',
        timeoutMs: options.timeoutMs ?? 300_000,
        signal: options.signal,
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0)
        throw new Error('systemd restart failed', { cause: result });
    },
    async journal(unit, lines, cursor, namespace, options = {}) {
      const result = await capture({
        command: 'journalctl',
        args: [
          ...(namespace ? [`--namespace=${namespace}`] : []),
          '--unit',
          unit,
          '--no-pager',
          '--output=short-iso',
          '--show-cursor',
          '--lines',
          String(lines),
          ...(cursor ? ['--after-cursor', cursor] : []),
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        ...options,
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0) {
        return cursor ? { status: 'gap' } : { status: 'unavailable' };
      }
      const values = result.stdout.split('\n').filter(Boolean);
      const cursorLine = values.findLast((line) => journalCursorOf(line) !== null);
      const nextCursor =
        (cursorLine === undefined ? null : journalCursorOf(cursorLine)) ?? cursor;
      if (!nextCursor) return { status: 'unavailable' };
      return {
        status: 'ok',
        lines: values.filter((line) => journalCursorOf(line) === null),
        cursor: nextCursor,
      };
    },
    async proveBoot(input) {
      const result = await capture({
        command: 'systemctl',
        args: [
          'show',
          input.unit,
          '--no-pager',
          '--property=FragmentPath',
          '--property=ExecStart',
          '--property=WorkingDirectory',
          '--property=EnvironmentFiles',
          '--property=MemoryMax',
          '--property=MemoryHigh',
          '--property=MemorySwapMax',
          '--property=CPUQuotaPerSecUSec',
          '--property=TasksMax',
          '--property=OOMPolicy',
          '--property=KillMode',
          '--property=Restart',
          '--property=RestartUSec',
          '--property=RestartSteps',
          '--property=RestartMaxDelayUSec',
          '--property=StartLimitIntervalUSec',
          '--property=StartLimitBurst',
          '--property=TimeoutStopUSec',
          '--property=LogNamespace',
        ],
        cwd: '/',
        pathPolicy: 'bounded-system',
        descendants: 'terminate-after-leader',
        timeoutMs: STAGE_QUERY_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
      if (result.exitCode !== 0) throw new Error('systemd boot proof failed');
      const fields = parseProperties(result.stdout);
      const fragment = scalarProperty(fields, 'FragmentPath');
      if (!fragment?.startsWith('/')) return false;
      // tolerates: a fragment that cannot be opened; the boot proof is then false, the refusing answer.
      const handle = await open(
        fragment,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch(() => null);
      if (!handle) return false;
      let digest: string;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 1_048_576) return false;
        digest = sha256Hex(await handle.readFile());
      } finally {
        await handle.close();
      }
      const cpuQuota = systemdDurationUsec(scalarProperty(fields, 'CPUQuotaPerSecUSec'));
      const restartUsec = systemdDurationUsec(scalarProperty(fields, 'RestartUSec'));
      const restartMaxDelayUsec = systemdDurationUsec(
        scalarProperty(fields, 'RestartMaxDelayUSec'),
      );
      const startLimitUsec = systemdDurationUsec(
        scalarProperty(fields, 'StartLimitIntervalUSec'),
      );
      const timeoutStopUsec = systemdDurationUsec(
        scalarProperty(fields, 'TimeoutStopUSec'),
      );
      let logLifecycleMatches = input.logLifecycle === undefined;
      if (input.logLifecycle) {
        const policyFile = path.join(
          '/etc/systemd',
          `journald@${input.logLifecycle.namespace}.conf.d`,
          'stitchdevkit.conf',
        );
        // tolerates: a policy file that cannot be opened; the log lifecycle stays unmatched, the refusing answer.
        const policyHandle = await open(
          policyFile,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        ).catch(() => null);
        if (policyHandle) {
          try {
            const policyStat = await policyHandle.stat();
            const policyDigest = policyStat.isFile()
              ? sha256Hex(await policyHandle.readFile())
              : null;
            logLifecycleMatches =
              policyDigest === input.logLifecycle.policySha256 &&
              scalarProperty(fields, 'LogNamespace') === input.logLifecycle.namespace;
          } finally {
            await policyHandle.close();
          }
        }
      }
      const launcherMatches = await verifyBootLauncher(input);
      return (
        digest === input.unitFragmentSha256 &&
        launcherMatches &&
        systemdEffectiveBindingMatches({
          execStart: scalarProperty(fields, 'ExecStart') ?? '',
          environmentFiles: fields.get('EnvironmentFiles') ?? [],
          executable: input.executable,
          environmentFile: input.environmentFile,
          projectEnvironmentFile: input.projectEnvironmentFile,
        }) &&
        scalarProperty(fields, 'WorkingDirectory') === input.cwd &&
        nullableInteger(scalarProperty(fields, 'MemoryMax')) === input.memoryLimitBytes &&
        cpuQuota !== null &&
        Math.abs(cpuQuota / 10_000 - input.cpuPercent) < 0.001 &&
        timeoutStopUsec === input.stopTimeoutMs * 1_000 &&
        logLifecycleMatches &&
        (!input.policy ||
          systemdManagedPolicyMatches({
            memoryLimitBytes: input.memoryLimitBytes,
            memoryHighBytes: nullableInteger(scalarProperty(fields, 'MemoryHigh')),
            memorySwapLimitBytes: nullableInteger(
              scalarProperty(fields, 'MemorySwapMax'),
            ),
            tasksMax: nullableInteger(scalarProperty(fields, 'TasksMax')),
            oomPolicy: scalarProperty(fields, 'OOMPolicy') ?? 'unknown',
            killMode: scalarProperty(fields, 'KillMode') ?? 'unknown',
            restart: scalarProperty(fields, 'Restart') ?? 'unknown',
            restartDelayMs: restartUsec === null ? null : restartUsec / 1_000,
            startLimitIntervalMs:
              startLimitUsec === null ? null : Math.round(startLimitUsec / 1_000),
            startLimitBurst: nullableInteger(scalarProperty(fields, 'StartLimitBurst')),
            restartSteps: nullableInteger(scalarProperty(fields, 'RestartSteps')),
            restartMaxDelayMs:
              restartMaxDelayUsec === null ? null : restartMaxDelayUsec / 1_000,
            policy: input.policy,
          }))
      );
    },
    async start(unit) {
      /* A unit that fell into its start limit is forgotten first, as every start here does. */
      const systemctl = async (args: readonly string[]) => {
        const result = await capture({
          command: 'systemctl',
          args: [...args],
          cwd: '/',
          pathPolicy: 'bounded-system',
          timeoutMs: 300_000,
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        });
        if (result.exitCode !== 0)
          throw new Error('systemd start failed', { cause: result });
        return result.stdout;
      };
      await startSystemdUnit(unit, {
        query: systemctl,
        run: async (args) => {
          await systemctl(args);
        },
      });
    },
    async probe(url, timeoutMs, options = {}) {
      try {
        const deadline = AbortSignal.timeout(timeoutMs);
        const response = await fetch(url, {
          ...(options.headers !== undefined ? { headers: options.headers } : {}),
          signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
        });
        return response.ok;
      } catch {
        options.signal?.throwIfAborted();
        return false;
      }
    },
  };
}
