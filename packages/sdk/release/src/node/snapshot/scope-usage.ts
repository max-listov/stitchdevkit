import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../../engine/command.ts';
import { parseProperties, scalarProperty } from '../../foreign-text/systemctl.ts';
import {
  nullableCgroupCounter,
  nullableInteger,
} from '../../host-apps/systemd-observation.ts';
import type { RunsSectionDataWriter } from './section-contracts.ts';

type RunUsageWriter = RunsSectionDataWriter['active'][number]['usage'];

function unavailableUsage(reason: string): RunUsageWriter {
  return {
    cpuUsageNSec: null,
    memoryCurrentBytes: null,
    metricEvidence: {
      cpuUsageNSec: { status: 'unavailable', reason },
      memoryCurrentBytes: { status: 'unavailable', reason },
    },
  };
}

/**
 * Reads live cgroup CPU and memory usage for an active run admission's transient systemd scope.
 * Never fabricates `0` when the scope is absent or accounting is disabled; sets the metric to
 * `null` and records explicit `metricEvidence: { status: 'unavailable', reason }`.
 */
export async function readScopeCgroupUsage(
  scopeUnit: string | null,
  options: { capture?: StageCapture; platform?: NodeJS.Platform } = {},
): Promise<RunUsageWriter> {
  if (scopeUnit === null || scopeUnit.trim().length === 0) {
    return unavailableUsage('no-scope-unit');
  }
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return unavailableUsage('unsupported-platform');
  }
  const capture = options.capture ?? runStageCommand;
  try {
    const result = await capture({
      command: 'systemctl',
      args: [
        'show',
        scopeUnit,
        '--no-pager',
        '--property=LoadState',
        '--property=ActiveState',
        '--property=CPUUsageNSec',
        '--property=MemoryCurrent',
      ],
      cwd: '/',
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, 5_000),
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (result.exitCode !== 0) {
      return unavailableUsage('systemctl-failed');
    }
    const fields = parseProperties(result.stdout);
    const loadState = scalarProperty(fields, 'LoadState');
    if (loadState === 'not-found') {
      return unavailableUsage('scope-not-found');
    }
    const cpu = nullableCgroupCounter(scalarProperty(fields, 'CPUUsageNSec'));
    const mem = nullableInteger(scalarProperty(fields, 'MemoryCurrent'));
    return {
      cpuUsageNSec: cpu === null ? null : cpu.toString(),
      memoryCurrentBytes: mem,
      metricEvidence: {
        cpuUsageNSec:
          cpu === null
            ? { status: 'unavailable', reason: 'cgroup-cpu-not-set' }
            : { status: 'available', reason: 'systemd-cgroup' },
        memoryCurrentBytes:
          mem === null
            ? { status: 'unavailable', reason: 'cgroup-memory-not-set' }
            : { status: 'available', reason: 'systemd-cgroup' },
      },
    };
  } catch {
    // tolerates: unavailable systemctl or transient scope query failure yields explicit unavailable evidence.
    return unavailableUsage('scope-query-failed');
  }
}
