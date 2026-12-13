import type { z } from 'zod';
import {
  sanitizeTerminalText,
  terminalCapabilities,
  terminalColors,
} from '../../terminal/terminal-presentation.ts';
import type { NodeUpdateStatusSchema } from './status.ts';

type NodeUpdateStatus = z.infer<typeof NodeUpdateStatusSchema>;
type Colors = ReturnType<typeof terminalColors>;
type Tone = 'good' | 'warn' | 'bad' | 'muted';

/** One field of the status: what it is, what it says, and how it should catch the eye. */
interface Field {
  label: string;
  value: string;
  tone?: Tone;
  /** What to run about it, printed under the value. */
  next?: string;
}

/** A span in its two largest units, rounded: `4m`, `2h 10m`, `3d 4h`. */
function span(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.round(milliseconds / 1000))}s`;
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return hours % 24
    ? `${Math.floor(hours / 24)}d ${hours % 24}h`
    : `${Math.floor(hours / 24)}d`;
}

/** When an instant is, read on this machine's clock: `09:46 UTC+4, in 7m`. */
interface Clock {
  now: number;
  timeZone: string | undefined;
}

function when(at: string, clock: Clock): string {
  const instant = Date.parse(at);
  if (!Number.isFinite(instant)) return sanitizeTerminalText(at);
  const delta = instant - clock.now;
  const near = Math.abs(delta) < 20 * 3_600_000;
  const local = new Intl.DateTimeFormat('en-GB', {
    ...(near ? {} : { day: 'numeric', month: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'shortOffset',
    ...(clock.timeZone ? { timeZone: clock.timeZone } : {}),
  })
    .format(instant)
    .replace(/GMT(?:\+0)?/u, 'UTC');
  return `${local}, ${delta >= 0 ? `in ${span(delta)}` : `${span(-delta)} ago`}`;
}

function newest(status: NodeUpdateStatus): Field {
  const freshness = status.freshness;
  const label = 'Newest';
  switch (freshness.status) {
    case 'current':
      return { label, value: 'this is the newest signed release', tone: 'good' };
    case 'behind':
      return {
        label,
        value: `${freshness.authorityVersion ?? 'a newer release'} is published`,
        tone: 'warn',
        next: 'devkit update',
      };
    case 'ahead':
      return {
        label,
        value: `ahead of the newest signed release (${freshness.authorityVersion ?? 'unknown'})`,
        tone: 'warn',
      };
    case 'unbound':
      return { label, value: 'unknown: no update source', tone: 'warn' };
    default:
      return {
        label,
        value: 'not checked yet: status reads nothing from the network',
        tone: 'muted',
        next: 'devkit update --check',
      };
  }
}

function source(status: NodeUpdateStatus): Field {
  const value = status.source;
  if (value === null)
    return {
      label: 'Source',
      value: 'not configured',
      tone: 'warn',
      next: 'devkit source --help',
    };
  const text =
    value.kind === 'github-releases'
      ? `signed GitHub Releases of ${value.repository}`
      : value.kind === 'http'
        ? value.url
        : value.kind === 'ssh'
          ? `${value.host}:${value.root}`
          : value.root;
  return { label: 'Source', value: sanitizeTerminalText(text) };
}

function updates(status: NodeUpdateStatus): Field {
  const hold = status.hold;
  if (hold === null) return { label: 'Updates', value: 'allowed', tone: 'good' };
  if (status.devBuild?.holdCreatedByDevDelivery)
    return {
      label: 'Updates',
      value: 'paused while a dev build runs here',
      tone: 'warn',
      next: 'bun run dev:restore   (in the DevKit checkout: back to the signed release)',
    };
  return {
    label: 'Updates',
    value: `paused: ${sanitizeTerminalText(hold.reason)}`,
    tone: 'warn',
    next: 'devkit resume',
  };
}

function schedule(status: NodeUpdateStatus, clock: Clock): Field {
  const scheduler = status.automaticUpdates;
  const label = 'Schedule';
  switch (scheduler.status) {
    case 'scheduled': {
      const every = `every ${span(scheduler.intervalSeconds * 1000)}`;
      const next = scheduler.nextRunAt
        ? ` · next ${when(scheduler.nextRunAt, clock)}`
        : '';
      const paused = status.hold ? ', and passes while updates are paused' : '';
      return { label, value: `${every}${next}${paused}`, tone: 'good' };
    }
    case 'projected':
      return { label, value: 'prepared, its launch is not verified', tone: 'warn' };
    case 'inactive':
      return { label, value: 'installed but not running', tone: 'bad' };
    case 'unlaunchable':
      return { label, value: 'loaded, but launchd cannot launch it', tone: 'bad' };
    case 'missing':
      return { label, value: 'not installed', tone: 'warn' };
    default:
      return { label, value: 'unconfirmed', tone: 'warn' };
  }
}

function lastRun(status: NodeUpdateStatus, clock: Clock): Field {
  const last = status.lastUpdate;
  if (last)
    return {
      label: 'Last run',
      value: `${last.status} · ${when(last.checkedAt, clock)}`,
      tone: last.status === 'failed' ? 'bad' : 'muted',
    };
  if (status.lastReceipt === 'unreadable')
    return {
      label: 'Last run',
      value: `unreadable: ${sanitizeTerminalText(status.lastReceiptFailure ?? 'reason not recorded')}`,
      tone: 'bad',
    };
  return { label: 'Last run', value: 'none recorded', tone: 'muted' };
}

function services(status: NodeUpdateStatus): Field {
  if (status.selfVerification === 'verified')
    return { label: 'Services', value: 'installed and verified', tone: 'good' };
  if (status.selfVerification === 'failed')
    return {
      label: 'Services',
      value: `verification failed: ${sanitizeTerminalText(status.selfVerificationFailure ?? 'reason not recorded')}`,
      tone: 'bad',
      next: 'devkit doctor',
    };
  return {
    label: 'Services',
    value: 'not installed',
    tone: 'warn',
    next: 'devkit update',
  };
}

function optionalFields(status: NodeUpdateStatus, clock: Clock): Field[] {
  const fields: Field[] = [];
  const build = status.devBuild;
  if (build)
    fields.push({
      label: 'Dev build',
      value: `${sanitizeTerminalText(build.generationName)} from ${sanitizeTerminalText(build.sourceLabel ?? 'a tree')} · installed ${when(build.installedAt, clock)} · signed release before it: ${build.previousReleaseVersion ?? 'none'}`,
    });
  else if (status.devBuildFailure)
    fields.push({
      label: 'Dev build',
      value: `unreadable: ${sanitizeTerminalText(status.devBuildFailure)}`,
      tone: 'bad',
    });
  if (status.keyRing)
    fields.push({
      label: 'Key ring',
      value: `v${status.keyRing.version} · key ${sanitizeTerminalText(status.keyRing.verifiedKeyId)}`,
    });
  else if (status.keyRingFailure)
    fields.push({
      label: 'Key ring',
      value: `unreadable: ${sanitizeTerminalText(status.keyRingFailure)}`,
      tone: 'bad',
    });
  if (status.consumerUpdateController?.status === 'stale')
    fields.push({
      label: 'Consumer update',
      value: `its program is stale: ${sanitizeTerminalText(status.consumerUpdateController.detail ?? '')}`,
      tone: 'warn',
      next: 'devkit update',
    });
  return fields;
}

function headline(status: NodeUpdateStatus, colors: Colors): string {
  const tone: Tone =
    status.selfVerification === 'failed'
      ? 'bad'
      : status.hold !== null || status.selfVerification === 'not-installed'
        ? 'warn'
        : 'good';
  const what = status.devBuild
    ? `dev build of ${status.devBuild.baseVersion}`
    : status.hold
      ? 'updates paused'
      : 'signed release';
  return `${colors[tone]}●${colors.reset} ${colors.bold}DevKit ${status.installedVersion ?? 'not installed'}${colors.reset} ${colors.muted}· ${what}${colors.reset}`;
}

/**
 * What a person reads of `devkit status`: one headline that says what runs here, then one aligned
 * field per question (is it the newest, where it updates from, whether it may, when it next tries),
 * each in words rather than a state name, and the command to run under the field it concerns.
 */
export function renderNodeUpdateStatus(
  status: NodeUpdateStatus,
  options: {
    colors?: Colors;
    now?: number;
    /** The zone times are read in; this machine's by default. */
    timeZone?: string;
  } = {},
): string {
  const colors = options.colors ?? terminalColors(terminalCapabilities());
  const clock: Clock = { now: options.now ?? Date.now(), timeZone: options.timeZone };
  const fields: Field[] = [
    services(status),
    newest(status),
    source(status),
    updates(status),
    schedule(status, clock),
    lastRun(status, clock),
    ...optionalFields(status, clock),
  ];
  const width = Math.max(...fields.map((field) => field.label.length));
  const lines = fields.flatMap((field) => {
    const tone = field.tone ? colors[field.tone] : '';
    const row = `  ${colors.muted}${field.label.padEnd(width)}${colors.reset}  ${tone}${field.value}${tone ? colors.reset : ''}`;
    return field.next
      ? [row, `  ${' '.repeat(width)}  ${colors.accent}→ ${field.next}${colors.reset}`]
      : [row];
  });
  return `${headline(status, colors)}\n${lines.join('\n')}\n`;
}
