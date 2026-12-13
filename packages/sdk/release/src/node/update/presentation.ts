import {
  formatTerminalBytes,
  formatTerminalDuration,
  sanitizeTerminalText,
  terminalCapabilities,
  terminalColors,
} from '../../terminal/terminal-presentation.ts';
import type { NodeUpdateResult, NodeUpdateStage } from './contract.ts';
import type { NodeUpdateScheduler } from './scheduler-contract.ts';
import { inferScheduledNextRunAt } from './scheduler-schedule.ts';

/** The progress line of each stage of `devkit update`. */
export const NODE_UPDATE_STAGE_TITLES: Readonly<Record<NodeUpdateStage, string>> = {
  preflight: 'Checking the node',
  delivery: 'Fetching the release',
  verification: 'Verifying the signature',
  replication: 'Updating the local source',
  materialize: 'Preparing artifacts',
  compile: 'Preparing the build',
  install: 'Installing and checking services',
  'self-verification': 'Verifying the installed version',
};

function updateTitle(result: NodeUpdateResult): string {
  switch (result.status) {
    case 'updated':
      return 'DevKit updated';
    case 'current':
      return 'The current version is installed';
    case 'available':
      return 'An update is available';
    case 'held':
      return 'Updates are held';
    case 'cancelled':
      return 'Update cancelled';
    case 'busy':
      return 'The node is busy with another update';
    default:
      return 'Update not completed';
  }
}

/** What a person reads of `devkit update`: the outcome, the source and what to do next. */
export function renderNodeUpdateResult(result: NodeUpdateResult): string {
  const colors = terminalColors(terminalCapabilities());
  const good = ['updated', 'current', 'available'].includes(result.status);
  const version =
    result.status === 'available'
      ? `${result.observedVersion ?? '—'} → ${result.available?.version ?? result.target?.version ?? '—'}`
      : (result.observedVersion ?? '—');
  return (
    `${good ? colors.good : colors.warn}${good ? '✓' : '!'} ${updateTitle(result)}${colors.reset} · ${version}\n` +
    `${colors.muted}${sanitizeTerminalText(result.detail)}${colors.reset}\n` +
    (result.busyHolder
      ? `Lock last taken by: pid ${result.busyHolder.pid} · since ${result.busyHolder.acquiredAt}\n`
      : '') +
    (result.target
      ? `Source: revision ${result.target.revision} · ${result.target.version}\n`
      : '') +
    (result.available &&
    result.target &&
    result.available.revision > result.target.revision
      ? `The next release is already available: ${result.available.version} · revision ${result.available.revision}\n`
      : '') +
    (result.proof
      ? `Verification: version and services confirmed${result.proof.inventory.outcome === 'degraded' ? `; applications: ${result.proof.inventory.errors} warnings` : ''}\n`
      : '') +
    `Time: ${formatTerminalDuration(result.elapsedMs)} · Received: ${formatTerminalBytes(result.transferredBytes)}\n` +
    (result.status === 'available'
      ? 'Install: devkit update\n'
      : result.status === 'incomplete-source'
        ? 'Configure the source: devkit source --help\n'
        : '')
  );
}

interface NodeReleaseRolloutSummary {
  readonly state: 'current' | 'self-updating' | 'held' | 'manual-required' | 'unreadable';
  readonly nextRunAt: string | null;
  readonly line: string;
}

/**
 * Summarizes one node's rollout state for a release report.
 *
 * A lagging node with an active automatic update timer and a configured source is never reported
 * as "cannot update": it reports that the node will update itself and states the next timer slot.
 */
export function describeNodeReleaseRollout(input: {
  label: string;
  expectedVersion: string;
  status: {
    installedVersion: string | null;
    selfVerification?: 'verified' | 'failed' | 'not-installed';
    hold: { reason: string } | null;
    source: unknown | null;
    automaticUpdates: Pick<
      NodeUpdateScheduler,
      'manager' | 'status' | 'intervalSeconds' | 'nextRunAt'
    >;
    lastUpdate?: { checkedAt: string } | null;
  } | null;
  unreadableReason?: string;
  updateAccess?: 'direct' | 'status-only';
  now?: Date;
  formatTime?: (iso: string) => string;
}): NodeReleaseRolloutSummary {
  const { label, expectedVersion, status } = input;
  if (status === null) {
    return {
      state: 'unreadable',
      nextRunAt: null,
      line: `${label}: ${sanitizeTerminalText(input.unreadableReason ?? 'status unreadable')}`,
    };
  }
  const installed = status.installedVersion ?? 'none';
  if (
    status.installedVersion === expectedVersion &&
    (status.selfVerification === undefined || status.selfVerification === 'verified')
  ) {
    return {
      state: 'current',
      nextRunAt: null,
      line: `${label} ${expectedVersion} (verified)`,
    };
  }
  if (status.hold !== null) {
    return {
      state: 'held',
      nextRunAt: null,
      line: `${label} ${installed} (held: ${sanitizeTerminalText(status.hold.reason)})`,
    };
  }
  if (status.automaticUpdates.status === 'scheduled' && status.source !== null) {
    const nextRunAt = inferScheduledNextRunAt({
      scheduler: status.automaticUpdates,
      lastCheckedAt: status.lastUpdate?.checkedAt ?? null,
      ...(input.now ? { now: input.now } : {}),
    });
    const when =
      nextRunAt !== null
        ? `at ${input.formatTime ? input.formatTime(nextRunAt) : nextRunAt}`
        : `within ${status.automaticUpdates.intervalSeconds / 60}m`;
    return {
      state: 'self-updating',
      nextRunAt,
      line: `${label} ${installed} → ${expectedVersion}: will update itself ${when}`,
    };
  }
  const reason =
    status.source === null
      ? 'no update source configured'
      : `automatic updates ${status.automaticUpdates.status}`;
  const accessNote =
    input.updateAccess === 'status-only' ? '; remote update is not permitted' : '';
  return {
    state: 'manual-required',
    nextRunAt: null,
    line: `${label} ${installed}, expected ${expectedVersion} (${reason}${accessNote})`,
  };
}
