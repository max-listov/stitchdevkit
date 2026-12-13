import type { HostAppRow } from '../host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../host-apps/dev-stand-discovery.ts';
import { describeHostAppRelease } from '../host-apps/product-release.ts';
import {
  formatTerminalBytes,
  formatTerminalDuration,
} from '../terminal/terminal-presentation.ts';
import { collectRowDomains } from './console-domains.ts';
import { measuredRowMetric } from './console-metrics.ts';
import type { AppsRowOrigin } from './console-nodes.ts';
import { type AppsReleaseEntry, findLatestProjectRelease } from './console-releases.ts';
import type {
  AppsLastControlFact,
  AppsNodeActivity,
  AppsPauseFact,
  AppsRowNodeFact,
} from './console-telemetry.ts';
import type { AppsGroupSummary } from './console-tree.ts';
import {
  appsApplicationLabel,
  formatRelativeAge,
  formatTerminalNanoseconds,
} from './presenters.ts';
import {
  cardBottomBorder,
  cardContentLine,
  cardDivider,
  cardTopBorder,
  formatDomainsLines,
  formatReleaseTransitionSummary,
} from './tui-card.ts';
import {
  formatUsageBar,
  formatUtcCompact,
  groupStateBadgeParts,
  kvLine,
  padStyled,
  paint,
  stateBadgeParts,
  TUI_ANSI,
} from './tui-format.ts';
import { buildGroupInspectorRows } from './tui-inspector-group.ts';

function formatApplicationState(row: HostAppRow): string {
  const application = row.application;
  if (!application) return paint('not declared', TUI_ANSI.muted);
  if (application.state.status !== 'observed') {
    return paint(`unknown · ${application.state.reason}`, TUI_ANSI.yellow);
  }
  const value = application.state.value;
  if (value.schema === 'managed-application-runtime-snapshot-state/v1') {
    const tone = value.snapshot.health === 'healthy' ? TUI_ANSI.green : TUI_ANSI.yellow;
    return `${paint(value.snapshot.health, tone)} ${paint('·', TUI_ANSI.muted)} ${paint(value.snapshot.lifecycle, TUI_ANSI.softText)}`;
  }
  const tone = value.readiness === 'ready' ? TUI_ANSI.green : TUI_ANSI.yellow;
  return `${paint(value.readiness, tone)} ${paint('·', TUI_ANSI.muted)} ${paint(value.lifecycle.status, TUI_ANSI.softText)}`;
}

function formatTrafficValue(traffic: HostAppRow['traffic']): string | null {
  if (!traffic) return null;
  if (traffic.via === 'direct') return paint('direct', TUI_ANSI.softText);
  if (traffic.via === 'unavailable') {
    return paint(`unavailable · ${traffic.reason}`, TUI_ANSI.yellow);
  }
  const routes = traffic.routes
    .map((route) => {
      const slotTone = route.slot === 'canonical' ? TUI_ANSI.green : TUI_ANSI.yellow;
      return `${paint(route.route, TUI_ANSI.softText)}:${paint(route.slot, slotTone)}${route.draining ? paint(' (draining)', TUI_ANSI.yellow) : ''}`;
    })
    .join(paint(', ', TUI_ANSI.muted));
  return `${paint('switch', TUI_ANSI.cyan)} ${paint('·', TUI_ANSI.muted)} ${routes || paint('no routes', TUI_ANSI.muted)}`;
}

/** `stop · ok · 5m ago · ml via apps-console`, or `… · operator via ops-panel (typed-call)`. */
function formatLastControl(last: AppsLastControlFact, nowMs: number): string {
  const tone = last.outcome === 'ok' ? TUI_ANSI.green : TUI_ANSI.yellow;
  const via = last.caller ? `${last.caller} (${last.surface})` : last.surface;
  return `${paint(`${last.action} · ${last.outcome}`, tone)} ${paint(`· ${formatRelativeAge(last.at, nowMs)} · ${last.actor ?? 'unknown'} via ${via}`, TUI_ANSI.softText)}`;
}

export function buildInspectorRows(input: {
  readonly row: HostAppRow;
  readonly fact?: AppsRowNodeFact;
  readonly pause?: AppsPauseFact;
  readonly origin?: AppsRowOrigin;
  readonly resolvedDomains?: ReadonlyMap<string, readonly string[]>;
  readonly releases?: readonly AppsReleaseEntry[];
  readonly completedOneshot: boolean;
  readonly nowMs: number;
  readonly innerWidth: number;
}): string[] {
  const {
    row,
    fact,
    pause,
    origin,
    resolvedDomains,
    releases,
    completedOneshot,
    nowMs,
    innerWidth,
  } = input;
  const lines: string[] = [];

  if (origin) {
    lines.push(
      kvLine(
        'Node',
        `${paint(origin.nodeId, origin.isRemote ? TUI_ANSI.boldMagenta : TUI_ANSI.cyan)} ${paint(`· ${origin.environment}`, TUI_ANSI.softText)}`,
      ),
    );
  }

  if (completedOneshot) {
    lines.push(
      kvLine('Job', paint('completed (oneshot · active/exited)', TUI_ANSI.cyan)),
    );
    const narrow = innerWidth < 46;
    if (fact?.activeEnteredAt) {
      lines.push(
        kvLine(
          'Finished',
          `${paint(formatRelativeAge(fact.activeEnteredAt, nowMs), TUI_ANSI.softText)} ${paint(narrow ? `· ${formatUtcCompact(fact.activeEnteredAt, true)}` : `(${formatUtcCompact(fact.activeEnteredAt, false)})`, TUI_ANSI.muted)}`,
        ),
      );
    } else if (row.uptimeMs !== null) {
      lines.push(
        kvLine(
          'Finished',
          paint(`${formatTerminalDuration(row.uptimeMs)} ago`, TUI_ANSI.softText),
        ),
      );
    }
  }
  if (pause) {
    const age = pause.pausedAt ? ` · ${formatRelativeAge(pause.pausedAt, nowMs)}` : '';
    lines.push(kvLine('Pause', paint(`${pause.reason}${age}`, TUI_ANSI.boldYellow)));
  }

  let releaseValue: string;
  if (row.productRelease) {
    releaseValue = `${paint(row.productRelease.version, TUI_ANSI.boldCyan)} ${paint(`(${row.releaseSha.slice(0, 10)})`, TUI_ANSI.muted)}`;
  } else if (fact?.productRelease) {
    releaseValue = paint(fact.productRelease, TUI_ANSI.boldCyan);
  } else if (row.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA) {
    releaseValue = paint(describeHostAppRelease(row), TUI_ANSI.cyan);
  } else if (fact?.source === 'dev-stand') {
    releaseValue = `${paint('dev-stand', TUI_ANSI.cyan)}${fact.runtime ? paint(` · ${fact.runtime}`, TUI_ANSI.softText) : ''}`;
  } else if (fact?.source === 'quick-run') {
    releaseValue = `${paint('quick-run', TUI_ANSI.cyan)}${fact.runtime ? paint(` · ${fact.runtime}`, TUI_ANSI.softText) : ''}`;
  } else {
    releaseValue = paint('unbound', TUI_ANSI.muted);
  }
  lines.push(kvLine('Release', releaseValue));

  const latestRelease =
    releases && releases.length > 0
      ? findLatestProjectRelease(
          releases,
          row.identity.projectId,
          origin?.environment ?? row.identity.environment,
        )
      : null;
  if (latestRelease) {
    const entry = latestRelease.entry;
    const relLabel =
      latestRelease.matchKind === 'exact'
        ? 'Last rel'
        : entry.environment === 'production'
          ? 'Prod rel'
          : 'Last rel';
    lines.push(
      kvLine(
        relLabel,
        paint(formatReleaseTransitionSummary(entry, nowMs), TUI_ANSI.cyan),
      ),
    );
  }

  const domains = collectRowDomains(row, fact, resolvedDomains);
  if (domains.length > 0) {
    const domainLines = formatDomainsLines(domains, innerWidth - 11);
    for (const [idx, line] of domainLines.entries()) {
      lines.push(
        idx === 0
          ? kvLine('Domains', paint(line, TUI_ANSI.cyan))
          : `${' '.repeat(11)}${paint(line, TUI_ANSI.cyan)}`,
      );
    }
  }

  const narrow = innerWidth < 46;
  if (fact?.lastDeployAt) {
    lines.push(
      kvLine(
        'Deployed',
        `${paint(formatRelativeAge(fact.lastDeployAt, nowMs), TUI_ANSI.softText)} ${paint(narrow ? `· ${formatUtcCompact(fact.lastDeployAt, true)}` : `(${formatUtcCompact(fact.lastDeployAt, false)})`, TUI_ANSI.muted)}`,
      ),
    );
  } else if (fact?.activeEnteredAt && !completedOneshot) {
    lines.push(
      kvLine(
        'Started',
        `${paint(formatRelativeAge(fact.activeEnteredAt, nowMs), TUI_ANSI.softText)} ${paint(narrow ? `· ${formatUtcCompact(fact.activeEnteredAt, true)}` : `(${formatUtcCompact(fact.activeEnteredAt, false)})`, TUI_ANSI.muted)}`,
      ),
    );
  }

  lines.push(
    kvLine(
      'Runtime',
      `${paint(row.contract, TUI_ANSI.softText)}${fact?.runtime && (row.productRelease || row.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA) ? paint(` · ${fact.runtime}`, TUI_ANSI.muted) : ''}`,
    ),
  );
  if (row.unit) lines.push(kvLine('Unit', paint(row.unit, TUI_ANSI.dimText)));
  lines.push(kvLine('Selector', paint(row.selector, TUI_ANSI.dimText)));

  lines.push('');

  const pidText =
    row.pid === null
      ? paint('—', TUI_ANSI.muted)
      : paint(String(row.pid), TUI_ANSI.white);
  if (completedOneshot) {
    lines.push(kvLine('PID', pidText));
  } else {
    const uptimeText =
      row.uptimeMs === null
        ? paint('—', TUI_ANSI.muted)
        : paint(formatTerminalDuration(row.uptimeMs), TUI_ANSI.softText);
    if (innerWidth >= 42) {
      lines.push(
        `${padStyled(kvLine('PID', pidText), 24)} ${kvLine('Uptime', uptimeText)}`,
      );
    } else {
      lines.push(kvLine('PID', pidText));
      lines.push(kvLine('Uptime', uptimeText));
    }
  }

  const restartTone =
    row.restarts === null
      ? TUI_ANSI.muted
      : row.restarts > 0
        ? TUI_ANSI.boldYellow
        : TUI_ANSI.softText;
  const nextDelay =
    row.state !== 'running' &&
    row.nextRestartDelayMs != null &&
    row.nextRestartDelayMs > 0
      ? paint(
          ` · next ${row.nextRestartDelayMs < 1_000 ? `${row.nextRestartDelayMs}ms` : formatTerminalDuration(row.nextRestartDelayMs)}`,
          TUI_ANSI.muted,
        )
      : '';
  lines.push(
    kvLine(
      'Restarts',
      `${paint(row.restarts === null ? '—' : String(row.restarts), restartTone)}${nextDelay}`,
    ),
  );

  const measuredCpu = measuredRowMetric(row, 'cpuPercent');
  const cpuText =
    measuredCpu === null
      ? paint('—', TUI_ANSI.muted)
      : paint(
          `${measuredCpu.toFixed(1)}%`,
          measuredCpu >= 100 ? TUI_ANSI.boldYellow : TUI_ANSI.white,
        );
  lines.push(
    kvLine(
      'CPU',
      `${cpuText} ${paint(`· ${row.metricEvidence.cpuPercent.status}`, TUI_ANSI.muted)}`,
    ),
  );
  lines.push(
    kvLine(
      'CPU total',
      `${paint(formatTerminalNanoseconds(row.cpuUsageNSecExact), row.cpuUsageNSecExact ? TUI_ANSI.softText : TUI_ANSI.muted)} ${paint(`· ${row.metricEvidence.cpuUsageNSec.status}`, TUI_ANSI.muted)}`,
    ),
  );

  const measuredMem = measuredRowMetric(row, 'memoryCurrentBytes');
  const measuredLimit = measuredRowMetric(row, 'memoryLimitBytes');
  const bar = formatUsageBar(measuredMem, measuredLimit, innerWidth >= 48 ? 10 : 8);
  if (bar && measuredMem !== null && measuredLimit !== null) {
    lines.push(
      kvLine(
        'Memory',
        `${paint(formatTerminalBytes(measuredMem), TUI_ANSI.white)} ${paint('/', TUI_ANSI.muted)} ${paint(formatTerminalBytes(measuredLimit), TUI_ANSI.dimText)}  ${bar}`,
      ),
    );
  } else {
    lines.push(
      kvLine(
        'Memory',
        `${paint(formatTerminalBytes(measuredMem), measuredMem !== null ? TUI_ANSI.white : TUI_ANSI.muted)} ${paint(`· ${row.metricEvidence.memoryCurrentBytes.status}`, TUI_ANSI.muted)}`,
      ),
    );
  }
  lines.push(
    kvLine(
      'Peak',
      `${paint(formatTerminalBytes(row.memoryPeakBytes), row.memoryPeakBytes !== null ? TUI_ANSI.softText : TUI_ANSI.muted)} ${paint(`· ${row.metricEvidence.memoryPeakBytes.status}`, TUI_ANSI.muted)}`,
    ),
  );
  if (!bar) {
    lines.push(
      kvLine(
        'Limit',
        `${paint(formatTerminalBytes(row.memoryLimitBytes), row.memoryLimitBytes !== null ? TUI_ANSI.softText : TUI_ANSI.muted)} ${paint(`· ${row.metricEvidence.memoryLimitBytes.status}`, TUI_ANSI.muted)}`,
      ),
    );
  }

  const traffic = formatTrafficValue(row.traffic);
  if (traffic) lines.push(kvLine('Traffic', traffic));
  if (fact && fact.ports.length > 0) {
    lines.push(kvLine('Ports', paint(fact.ports.join(', '), TUI_ANSI.cyan)));
  }

  lines.push(
    kvLine(
      'Incident',
      row.incident
        ? paint(row.incident, TUI_ANSI.boldRed)
        : paint('none', TUI_ANSI.muted),
    ),
  );
  if (fact?.lastFailureKind) {
    const failAge = fact.lastFailureAt
      ? ` · ${formatRelativeAge(fact.lastFailureAt, nowMs)}`
      : '';
    lines.push(
      kvLine('Last fail', paint(`${fact.lastFailureKind}${failAge}`, TUI_ANSI.red)),
    );
  }
  if (fact?.lastControl) {
    lines.push(kvLine('Last action', formatLastControl(fact.lastControl, nowMs)));
  }
  if (row.schedule) {
    const schedule = row.schedule;
    lines.push(
      kvLine(
        'Schedule',
        `${paint(schedule.timer, TUI_ANSI.cyan)} ${paint(`· ${schedule.armed ? 'armed' : 'not armed'}${schedule.running ? ' · running' : ''}`, TUI_ANSI.softText)}`,
      ),
    );
    const last = schedule.lastRun;
    lines.push(
      kvLine(
        'Last run',
        last
          ? paint(
              `${last.result} (${last.exitCode} ${last.exitStatus}) · ${formatRelativeAge(last.finishedAt, nowMs)}`,
              last.result === 'success' ? TUI_ANSI.green : TUI_ANSI.red,
            )
          : paint('none yet', TUI_ANSI.muted),
      ),
    );
  }
  lines.push(kvLine('App state', formatApplicationState(row)));

  return lines;
}

/** Render the bordered right-hand inspector card for the currently selected row or group. */
export function renderInspectorCard(input: {
  readonly row: HostAppRow | undefined;
  readonly group?: AppsGroupSummary;
  readonly origin?: AppsRowOrigin;
  readonly activity?: AppsNodeActivity;
  readonly resolvedDomains?: ReadonlyMap<string, readonly string[]>;
  readonly releases?: readonly AppsReleaseEntry[];
  readonly fact?: AppsRowNodeFact;
  readonly pause?: AppsPauseFact;
  readonly completedOneshot?: boolean;
  readonly nowMs: number;
  readonly width: number;
  readonly height: number;
  readonly focused: boolean;
  readonly offset: number;
  readonly selectedPosition: number;
  readonly totalRows: number;
}): string[] {
  const { width, height, focused, row, group } = input;
  const borderTone = focused ? TUI_ANSI.borderFocus : TUI_ANSI.border;
  if (height < 5 || width < 16) {
    return Array.from({ length: Math.max(0, height) }, () => '');
  }
  const innerWidth = Math.max(1, width - 4);
  const title = focused ? 'INSPECTOR (ACTIVE)' : 'INSPECTOR';
  const footer =
    input.totalRows > 0
      ? `${group ? 'Space fold · s/u/r/d · ' : 's/u/r/d · '}Tab focus · i hide · ${input.selectedPosition}/${input.totalRows}`
      : 'Tab focus · i hide';

  if (group) {
    const badge = groupStateBadgeParts(group, false);
    const headerLine = `${paint(group.alias, TUI_ANSI.boldWhite)}  ${paint(badge.text, badge.tone)}`;
    const bodyLines = buildGroupInspectorRows({
      group,
      activity: input.activity,
      ...(input.resolvedDomains ? { resolvedDomains: input.resolvedDomains } : {}),
      ...(input.releases ? { releases: input.releases } : {}),
      nowMs: input.nowMs,
      innerWidth,
    });
    const bodyHeight = Math.max(0, height - 4);
    const maxOffset = Math.max(0, bodyLines.length - bodyHeight);
    const clampedOffset = Math.min(Math.max(0, input.offset), maxOffset);
    const visible = bodyLines.slice(clampedOffset, clampedOffset + bodyHeight);
    const padded = [
      ...visible,
      ...Array.from({ length: Math.max(0, bodyHeight - visible.length) }, () => ''),
    ];
    return [
      cardTopBorder(title, width, borderTone),
      cardContentLine(headerLine, width, borderTone),
      cardDivider(width, borderTone),
      ...padded.map((line) => cardContentLine(line, width, borderTone)),
      cardBottomBorder(footer, width, borderTone),
    ];
  }

  if (!row) {
    const emptyRows = Math.max(0, height - 2);
    return [
      cardTopBorder(title, width, borderTone),
      ...Array.from({ length: emptyRows }, (_, index) =>
        cardContentLine(
          index === 0 ? paint('No process selected', TUI_ANSI.muted) : '',
          width,
          borderTone,
        ),
      ),
      cardBottomBorder(footer, width, borderTone),
    ];
  }

  const completed = input.completedOneshot === true;
  const badge = stateBadgeParts(row.state, input.pause, false, completed);
  const headerLine = `${paint(appsApplicationLabel(row), TUI_ANSI.boldWhite)}  ${paint(badge.text, badge.tone)}`;
  const bodyLines = buildInspectorRows({
    row,
    fact: input.fact,
    pause: input.pause,
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.resolvedDomains ? { resolvedDomains: input.resolvedDomains } : {}),
    ...(input.releases ? { releases: input.releases } : {}),
    completedOneshot: completed,
    nowMs: input.nowMs,
    innerWidth,
  });
  const bodyHeight = Math.max(0, height - 4);
  const maxOffset = Math.max(0, bodyLines.length - bodyHeight);
  const clampedOffset = Math.min(Math.max(0, input.offset), maxOffset);
  const visible = bodyLines.slice(clampedOffset, clampedOffset + bodyHeight);
  const padded = [
    ...visible,
    ...Array.from({ length: Math.max(0, bodyHeight - visible.length) }, () => ''),
  ];

  return [
    cardTopBorder(title, width, borderTone),
    cardContentLine(headerLine, width, borderTone),
    cardDivider(width, borderTone),
    ...padded.map((line) => cardContentLine(line, width, borderTone)),
    cardBottomBorder(footer, width, borderTone),
  ];
}
