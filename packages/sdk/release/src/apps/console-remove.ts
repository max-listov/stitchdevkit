import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import { parseDevStandOwnership } from '../dev-stand/ownership-section.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { changeStandLists } from '../node/settings/stand-lists.ts';
import { parseQuickRunOwnership } from '../quick-run/ownership.ts';
import { LAUNCHCTL } from '../supervisor/launchctl.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from '../supervisor/launchd-labels.ts';
import {
  type LaunchctlRunner,
  resolveLaunchdUserDomain,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import {
  parseLaunchdDevStandOwnership,
  parseLaunchdQuickRunOwnership,
} from '../supervisor/launchd-managed-ownership.ts';
import { defaultDarwinLaunchdPaths } from '../supervisor/launchd-managed-plist.ts';

/** Structured result returned by a host service control or delete operation. */
export interface AppsUnitControlResult {
  readonly status: 'ok' | 'failed' | 'cancelled' | 'unsupported';
  readonly detail?: string;
}

type AppsSystemctlRunner = (
  args: readonly string[],
  signal?: AbortSignal,
) => Promise<{
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}>;

/** Injectable filesystem and command seams for unit control and deletion tests. */
export interface AppsRemoveHostOptions {
  readonly systemdUnitDir?: string;
  readonly policyDir?: string;
  readonly stateRoot?: string;
  readonly agentsDir?: string;
  readonly uid?: number;
  readonly runSystemctl?: AppsSystemctlRunner;
  readonly runLaunchctl?: LaunchctlRunner;
}

const SYSTEMD_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,247}\.(service|timer)$/;
const DARWIN_LAUNCHD_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,247}$/;

function isProtectedInfrastructureUnit(unit: string): boolean {
  const lower = unit.toLowerCase();
  if (
    lower.startsWith('stitchdevkit') ||
    lower.startsWith('stitchwire') ||
    lower.startsWith('systemd-')
  ) {
    return true;
  }
  if (lower.startsWith('com.stitchdevkit.')) {
    return (
      !lower.startsWith(DEV_STAND_LAUNCHD_LABEL_PREFIX) &&
      !lower.startsWith(QUICK_RUN_LAUNCHD_LABEL_PREFIX)
    );
  }
  return false;
}

/** Validate systemd unit names fail-closed against path traversal and infrastructure names. */
export function validateSystemdUnits(units: readonly string[]): string | null {
  if (units.length === 0) return 'No target units declared.';
  for (const unit of units) {
    if (!SYSTEMD_UNIT_PATTERN.test(unit) || unit.includes('..')) {
      return `Refused invalid unit name: ${unit}`;
    }
    if (isProtectedInfrastructureUnit(unit)) {
      return `Refused to control protected infrastructure unit: ${unit}`;
    }
  }
  return null;
}

/** Validate a macOS launchd label/plist identifier fail-closed. */
export function validateDarwinUnit(
  unit: string,
): { readonly label: string } | { readonly error: string } {
  if (!DARWIN_LAUNCHD_PATTERN.test(unit) || unit.includes('..')) {
    return { error: `Refused invalid launchd unit name: ${unit}` };
  }
  if (isProtectedInfrastructureUnit(unit)) {
    return { error: `Refused to control protected infrastructure unit: ${unit}` };
  }
  if (!unit.startsWith('com.stitchdevkit.') && !unit.endsWith('.plist')) {
    return { error: `Unsupported launchd unit identifier: ${unit}` };
  }
  const label = unit.endsWith('.plist') ? unit.slice(0, -'.plist'.length) : unit;
  return { label };
}

/** Run `systemctl --no-ask-password` through the finite command runner. */
export async function defaultSystemctlRunner(
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const outcome = await runFiniteCommand({
    argv: ['systemctl', '--no-ask-password', ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 256 * 1024 } },
    timeoutMs: 60_000,
    ...(signal ? { signal } : {}),
  });
  return {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stdout: commandText(outcome, 'stdout', { trim: true, invalid: 'replace' }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
}

function isOwnedLinuxUnit(bytes: Uint8Array): boolean {
  return parseDevStandOwnership(bytes) !== null || parseQuickRunOwnership(bytes) !== null;
}

function isOwnedDarwinPlist(bytes: Uint8Array): boolean {
  return (
    parseLaunchdDevStandOwnership(bytes) !== null ||
    parseLaunchdQuickRunOwnership(bytes) !== null
  );
}

/**
 * Preflight DevKit DEV-stand/quick-run ownership on every target Linux unit (and any owned
 * companion `.timer`), stop, disable, unlink, reload systemd, reset-failed, and prune
 * the lists of stands a run may pause. Refuses fail-closed before mutating anything if any unit is foreign.
 */
export async function runLinuxUnitRemove(
  units: readonly string[],
  options: AppsRemoveHostOptions & { readonly signal?: AbortSignal } = {},
): Promise<AppsUnitControlResult> {
  const error = validateSystemdUnits(units);
  if (error) return { status: 'failed', detail: error };
  const systemdUnitDir = options.systemdUnitDir ?? '/etc/systemd/system';
  const platformPaths = hostAppsPlatformPaths({ platform: 'linux' });
  const policyDir = options.policyDir ?? path.dirname(platformPaths.profileFile);
  const runSystemctl = options.runSystemctl ?? defaultSystemctlRunner;
  const signal = options.signal;

  const candidateUnits = new Set<string>(units);
  for (const unit of units) {
    if (!unit.endsWith('.service')) continue;
    const timerUnit = `${unit.slice(0, -'.service'.length)}.timer`;
    if (candidateUnits.has(timerUnit)) continue;
    const timerRead = await readBoundedRegularFileNoFollow(
      path.join(systemdUnitDir, timerUnit),
    );
    if (timerRead.status === 'refused') {
      return {
        status: 'failed',
        detail: `Refused unsafe companion timer ${timerUnit}: ${timerRead.detail}`,
      };
    }
    if (timerRead.status === 'present' && isOwnedLinuxUnit(timerRead.bytes)) {
      candidateUnits.add(timerUnit);
    }
  }

  const verifiedUnits: string[] = [];
  const verifiedPaths: string[] = [];
  for (const unit of candidateUnits) {
    const unitPath = path.join(systemdUnitDir, unit);
    const read = await readBoundedRegularFileNoFollow(unitPath);
    if (read.status === 'refused') {
      return {
        status: 'failed',
        detail: `Refused unsafe unit file ${unit}: ${read.detail}`,
      };
    }
    if (read.status === 'absent') {
      return {
        status: 'failed',
        detail: `Refused to remove ${unit}: owned unit file not found in ${systemdUnitDir}`,
      };
    }
    if (!isOwnedLinuxUnit(read.bytes)) {
      return {
        status: 'failed',
        detail: `Refused to remove foreign unit ${unit}: missing DevKit DEV-stand or ad-hoc process ownership`,
      };
    }
    verifiedUnits.push(unit);
    verifiedPaths.push(unitPath);
  }

  try {
    if (verifiedUnits.length > 0) {
      const failure = await removeVerifiedUnitFiles({
        units: verifiedUnits,
        paths: verifiedPaths,
        runSystemctl,
        ...(signal ? { signal } : {}),
      });
      if (failure) return failure;
    }
    try {
      await changeStandLists({
        settingsDirectory: policyDir,
        entries: verifiedUnits.map((unit) => ({ unit, list: null, reason: '' })),
        why: 'its unit was removed from this node',
      });
    } catch (policyError) {
      return {
        status: 'failed',
        detail: `Units removed, but the lists of stands were not updated: ${policyError instanceof Error ? policyError.message : String(policyError)}`,
      };
    }
    return { status: 'ok' };
  } catch (caught) {
    if (signal?.aborted) return { status: 'cancelled' };
    return {
      status: 'failed',
      detail: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

/**
 * Stop the verified units (timers first, so none starts a run meanwhile), disable them, unlink
 * their files, reload systemd and clear their failed state. Answers the failure that stops it, or
 * `null` when every step that must succeed did.
 */
async function removeVerifiedUnitFiles(input: {
  readonly units: readonly string[];
  readonly paths: readonly string[];
  readonly runSystemctl: AppsSystemctlRunner;
  readonly signal?: AbortSignal;
}): Promise<AppsUnitControlResult | null> {
  const { units, runSystemctl, signal } = input;
  const stopOrder = [
    ...units.filter((unit) => unit.endsWith('.timer')),
    ...units.filter((unit) => !unit.endsWith('.timer')),
  ];
  const stopOutcome = await runSystemctl(['stop', '--', ...stopOrder], signal);
  if (stopOutcome.exitCode !== 0) {
    return {
      status: 'failed',
      detail:
        stopOutcome.stderr ||
        stopOutcome.stdout ||
        `systemctl stop exited with ${stopOutcome.exitCode ?? stopOutcome.signal ?? 'error'}`,
    };
  }
  // tolerates: disable exits non-zero when units have no [Install] section or are not enabled.
  await runSystemctl(['disable', '--', ...units], signal).catch(() => undefined);
  for (const unitPath of input.paths) {
    await orNullWhenAbsent(() => unlink(unitPath));
  }
  const reloadOutcome = await runSystemctl(['daemon-reload'], signal);
  if (reloadOutcome.exitCode !== 0) {
    return {
      status: 'failed',
      detail:
        reloadOutcome.stderr ||
        reloadOutcome.stdout ||
        `systemctl daemon-reload exited with ${reloadOutcome.exitCode ?? reloadOutcome.signal ?? 'error'}`,
    };
  }
  // tolerates: reset-failed exits non-zero when removed units are already unloaded or not in failed state.
  await runSystemctl(['reset-failed', '--', ...units], signal).catch(() => undefined);
  return null;
}

/**
 * Preflight DevKit DEV-stand/quick-run LaunchAgent ownership on every target plist (`O_NOFOLLOW`),
 * stop via `launchctl`, and unlink. Refuses fail-closed before mutating anything if foreign.
 */
export async function runDarwinUnitRemove(
  units: readonly string[],
  options: AppsRemoveHostOptions & { readonly signal?: AbortSignal } = {},
): Promise<AppsUnitControlResult> {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) {
    return { status: 'unsupported', detail: 'macOS user domain uid is unavailable.' };
  }
  const agentsDir = options.agentsDir ?? defaultDarwinLaunchdPaths().agentsDir;
  const signal = options.signal;
  const runLaunchctl: LaunchctlRunner =
    options.runLaunchctl ??
    ((args, opts) =>
      runFiniteCommand({
        argv: [LAUNCHCTL, ...args],
        cwd: '/',
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: 256 * 1024 } },
        timeoutMs: opts?.timeoutMs ?? 60_000,
        ...(signal ? { signal } : {}),
      }));

  const verified: Array<{ readonly label: string; readonly plistPath: string }> = [];
  for (const unit of units) {
    const validated = validateDarwinUnit(unit);
    if ('error' in validated) return { status: 'failed', detail: validated.error };
    const plistPath = path.join(agentsDir, `${validated.label}.plist`);
    const read = await readBoundedRegularFileNoFollow(plistPath);
    if (read.status === 'refused') {
      return {
        status: 'failed',
        detail: `Refused unsafe LaunchAgent plist ${validated.label}: ${read.detail}`,
      };
    }
    if (read.status === 'absent') {
      return {
        status: 'failed',
        detail: `Refused to delete ${validated.label}: owned LaunchAgent plist not found`,
      };
    }
    if (!isOwnedDarwinPlist(read.bytes)) {
      return {
        status: 'failed',
        detail: `Refused to delete foreign LaunchAgent ${validated.label}: missing DevKit DEV-stand or ad-hoc process ownership`,
      };
    }
    verified.push({ label: validated.label, plistPath });
  }

  let domain: string;
  try {
    domain = await resolveLaunchdUserDomain(uid, runLaunchctl);
  } catch (caught) {
    if (signal?.aborted) return { status: 'cancelled' };
    return {
      status: 'failed',
      detail: caught instanceof Error ? caught.message : String(caught),
    };
  }

  for (const item of verified) {
    try {
      await stopLaunchdAgent({
        domain,
        label: item.label,
        plistPath: item.plistPath,
        runLaunchctl,
      });
      await orNullWhenAbsent(() => unlink(item.plistPath));
    } catch (caught) {
      if (signal?.aborted) return { status: 'cancelled' };
      return {
        status: 'failed',
        detail: caught instanceof Error ? caught.message : String(caught),
      };
    }
  }
  return { status: 'ok' };
}
