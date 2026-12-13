import type { RestartDevStandResult, UpDevStandResult } from './lifecycle.ts';
import type { DownDevStandResult } from './lifecycle-down.ts';
import type { DevStandStatusResult } from './observe.ts';
import type {
  DevStandGraphResult,
  DevStandPortsResult,
  DevStandReadyResult,
} from './overview.ts';
import type { ApplyDevStandResult, ExplainDevStandResult } from './reconcile.ts';
import type { RemoveDevStandResult } from './remove.ts';

/* The human lines of each `devkit-dev` command; `--json` prints the result itself. */

export function formatExplainText(result: ExplainDevStandResult): string[] {
  const lines: string[] = [
    `DEV stand: ${result.plan.id} (${result.plan.repoRoot})`,
    `Identity: User=${result.plan.user} Group=${result.plan.group}`,
    `Slice: ${result.plan.slice.unit}`,
    `Start waves: ${result.startWaves.map((wave) => `[${wave.join(', ')}]`).join(' -> ')}`,
    `Stop waves: ${result.stopWaves.map((wave) => `[${wave.join(', ')}]`).join(' -> ')}`,
  ];
  for (const unit of result.plan.units) {
    lines.push(
      '',
      `--- ${unit.unit} (${unit.roleId}, sha256=${unit.contentSha256.slice(0, 12)}) ---`,
    );
    lines.push(unit.contents.trimEnd());
  }
  return lines;
}

export function formatApplyText(result: ApplyDevStandResult): string[] {
  const lines: string[] = [
    `Applied DEV stand "${result.id}" (${result.repoRoot})`,
    `  slice ${result.slice.unit}: ${result.slice.action}`,
  ];
  for (const unit of result.units) {
    lines.push(`  unit ${unit.unit} (${unit.roleId}): ${unit.action}`);
  }
  lines.push(`  release-memory.json: ${result.memoryPolicy.status}`);
  for (const warning of result.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

export function formatUpText(result: UpDevStandResult): string[] {
  const lines: string[] = [`Started DEV stand "${result.id}"`];
  for (const [index, wave] of result.startedWaves.entries()) {
    lines.push(`  wave ${index + 1}: ${wave.join(', ')}`);
  }
  for (const warning of result.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

export function formatDownText(result: DownDevStandResult): string[] {
  const lines: string[] = [`Stopped DEV stand "${result.id}"`];
  for (const [index, wave] of result.stoppedWaves.entries()) {
    lines.push(`  wave ${index + 1}: ${wave.join(', ')}`);
  }
  if (result.alreadyStoppedUnits.length > 0) {
    lines.push(`  already stopped: ${result.alreadyStoppedUnits.join(', ')}`);
  }
  if (result.offAtBoot.length > 0) {
    lines.push(`  stays down after a reboot: ${result.offAtBoot.join(', ')}`);
  }
  return lines;
}

export function formatRestartText(result: RestartDevStandResult): string[] {
  return [...formatDownText(result.down), ...formatUpText(result.up)];
}

/**
 * A scheduled role's timer in one word: armed, stopped, or missing, which `down` never makes it;
 * `unknown` when systemd gave no answer about it, which is not a stopped timer.
 */
function timerVerdict(
  timer: NonNullable<DevStandStatusResult['roles'][number]['timer']>,
) {
  if (timer.unitFileState === 'absent' || timer.loadState === 'not-found')
    return 'timer missing';
  if (timer.activeState === 'unknown') return 'timer unknown';
  if (timer.activeState === 'active')
    return `armed (${timer.activeState}/${timer.subState})`;
  return `stopped (${timer.activeState}/${timer.subState})`;
}

/** The lines `devkit-dev status` prints. */
export function formatStatusText(result: DevStandStatusResult): string[] {
  const lines: string[] = [
    `DEV stand: ${result.id} (${result.repoRoot}, slice=${result.slice})`,
  ];
  for (const role of result.roles) {
    const pid = role.mainPid !== null ? ` pid=${role.mainPid}` : '';
    const mem =
      role.memoryCurrentBytes !== null
        ? ` mem=${Math.round(role.memoryCurrentBytes / (1024 * 1024))}MiB`
        : '';
    const restarts = role.restarts !== null ? ` restarts=${role.restarts}` : '';
    const since = role.startedAt !== null ? ` since=${role.startedAt}` : '';
    const pause =
      role.pausedByRun !== null
        ? ` PAUSED(pid=${role.pausedByRun.pid}${role.pausedByRun.label ? ` ${role.pausedByRun.label}` : ''})`
        : '';
    lines.push(
      role.timer === null
        ? `  ${role.roleId} (${role.unit}): ${role.activeState}/${role.subState} file=${role.unitFileState}${pid}${restarts}${since}${mem}${pause}`
        : `  ${role.roleId} (${role.timer.unit}): ${timerVerdict(role.timer)} file=${role.timer.unitFileState}; run ${role.activeState}/${role.subState} file=${role.unitFileState}${pid}${restarts}${since}${mem}${pause}`,
    );
  }
  for (const stale of result.staleUnits) {
    lines.push(`  stale: ${stale.unit} (role=${stale.roleId})`);
  }
  return lines;
}

export function formatRemoveText(result: RemoveDevStandResult): string[] {
  const lines: string[] = [`Removed DEV stand "${result.id}" (${result.repoRoot})`];
  if (result.removedUnits.length > 0) {
    lines.push(`  removed: ${result.removedUnits.join(', ')}`);
  }
  if (result.alreadyAbsentUnits.length > 0) {
    lines.push(`  already absent: ${result.alreadyAbsentUnits.join(', ')}`);
  }
  lines.push(`  release-memory.json: ${result.memoryPolicy.status}`);
  if (result.withdrawnDeclarations.length > 0) {
    lines.push(`  dev-stands.json: withdrew ${result.withdrawnDeclarations.join(', ')}`);
  }
  for (const warning of result.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

/** Execute one `devkit-dev` CLI invocation against a discovered repository declaration. */

export function formatReadyText(result: DevStandReadyResult): string[] {
  return [
    `${result.id}: ${result.ready ? 'ready' : 'not ready'}`,
    ...result.roles.map(
      (role) =>
        `  ${role.id} (${role.kind}) ${role.state}${role.waitingOn === null ? '' : ` — ${role.waitingOn}`}`,
    ),
  ];
}

export function formatPortsText(result: DevStandPortsResult): string[] {
  return result.roles.map(
    (role) =>
      `${role.id} ${role.state}: ${role.ports.length === 0 ? 'no listening ports' : role.ports.join(', ')}`,
  );
}

export function formatGraphText(result: DevStandGraphResult): string[] {
  return [
    ...result.roles.map((role) => {
      const deps = role.dependsOn.map(
        (dependency) => `${dependency.role} ${dependency.condition}`,
      );
      const timing =
        role.activeAtMs === null ? '' : ` · active at +${role.activeAtMs} ms`;
      return `${role.id} (${role.kind})${deps.length === 0 ? '' : ` after ${deps.join(', ')}`}${timing}`;
    }),
    `critical chain: ${result.criticalChain.length === 0 ? 'none started yet' : result.criticalChain.join(' -> ')}`,
  ];
}
