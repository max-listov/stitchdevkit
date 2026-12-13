import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import {
  orNullWhenAbsent,
  readTextOrNull,
  statOrNull,
} from '../../../src/fs-presence.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import { parseDevStandOwnership } from '../dev-stand/ownership-section.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { NODE_DEV_STANDS_POLICY_FILE } from '../node/dev-stands/contract.ts';
import {
  declaredDevStandUnits,
  withdrawRemovedDevStands,
} from '../node/dev-stands/policy-withdraw.ts';
import {
  archivePreviousPolicy,
  NODE_POLICY_HISTORY_DIRECTORY,
} from '../node/policy/policy.ts';
import {
  RELEASE_MEMORY_FILE,
  ReleaseMemoryFileSchema,
} from '../node/policy/release-memory-contract.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { parseQuickRunOwnership } from '../quick-run/ownership.ts';
import { LAUNCHCTL } from '../supervisor/launchctl-stage.ts';
import {
  type LaunchctlRunner,
  resolveLaunchdUserDomain,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import {
  parseLaunchdDevStandOwnership,
  parseLaunchdQuickRunOwnership,
} from '../supervisor/launchd-managed-ownership.ts';
import {
  DEV_STAND_LAUNCHD_LABEL_PREFIX,
  defaultDarwinLaunchdPaths,
  QUICK_RUN_LAUNCHD_LABEL_PREFIX,
} from '../supervisor/launchd-managed-plist.ts';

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

function parseReleaseMemoryText(text: string) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // tolerates: corrupt release-memory.json is left untouched rather than crashing post-delete cleanup.
    return null;
  }
  const parsed = ReleaseMemoryFileSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

async function preflightReleaseMemoryRemoval(input: {
  readonly policyDir: string;
  readonly removedUnits: ReadonlySet<string>;
}): Promise<string | null> {
  const target = path.join(input.policyDir, RELEASE_MEMORY_FILE);
  const existingText = await readTextOrNull(target);
  const existing = existingText === null ? null : parseReleaseMemoryText(existingText);
  if (!existing) return null;
  const nextPause = existing.pauseSystemd.filter(
    (entry) => !input.removedUnits.has(entry.unit),
  );
  const nextKeep = (existing.keepSystemd ?? []).filter(
    (entry) => !input.removedUnits.has(entry.unit),
  );
  if (nextPause.length === 0 && nextKeep.length > 0) {
    return `Refused to delete: removing units would leave zero pausable stands in ${RELEASE_MEMORY_FILE} while ${nextKeep.length} kept stand(s) remain; remove the remaining kept entries or keep another pausable stand first`;
  }
  return null;
}

async function pruneReleaseMemoryUnits(input: {
  readonly policyDir: string;
  readonly stateRoot: string;
  readonly removedUnits: ReadonlySet<string>;
}): Promise<void> {
  const target = path.join(input.policyDir, RELEASE_MEMORY_FILE);
  const preText = await readTextOrNull(target);
  const preDoc = preText === null ? null : parseReleaseMemoryText(preText);
  if (
    !preDoc ||
    (!preDoc.pauseSystemd.some((entry) => input.removedUnits.has(entry.unit)) &&
      !(preDoc.keepSystemd ?? []).some((entry) => input.removedUnits.has(entry.unit)))
  ) {
    return;
  }
  const update = async () => {
    const currentText = await readTextOrNull(target);
    const current = currentText === null ? null : parseReleaseMemoryText(currentText);
    if (!current || currentText === null) return;
    const nextPause = current.pauseSystemd.filter(
      (entry) => !input.removedUnits.has(entry.unit),
    );
    const nextKeep = (current.keepSystemd ?? []).filter(
      (entry) => !input.removedUnits.has(entry.unit),
    );
    if (nextPause.length === 0 && nextKeep.length > 0) {
      throw new Error(
        `removing units leaves zero pausable stands in ${RELEASE_MEMORY_FILE} while ${nextKeep.length} kept stand(s) remain`,
      );
    }
    const historyDir = path.join(input.stateRoot, NODE_POLICY_HISTORY_DIRECTORY);
    // tolerates: policy history archive dir unavailable on an unmanaged host; policy file still updates safely.
    await archivePreviousPolicy(
      historyDir,
      RELEASE_MEMORY_FILE,
      currentText,
      new Date(),
    ).catch(() => undefined);
    if (nextPause.length === 0 && nextKeep.length === 0) {
      await orNullWhenAbsent(() => unlink(target));
      return;
    }
    const nextDoc = ReleaseMemoryFileSchema.parse({
      schema: 'release-memory/v1',
      pauseSystemd: nextPause,
      ...(nextKeep.length > 0 ? { keepSystemd: nextKeep } : {}),
      ...(current.systemdSlice !== undefined
        ? { systemdSlice: current.systemdSlice }
        : {}),
    });
    await writeFileAtomic(target, `${JSON.stringify(nextDoc, null, 2)}\n`, {
      mode: 0o644,
    });
  };
  const stateStat = await statOrNull(input.stateRoot);
  if (stateStat?.isDirectory()) {
    await withNodeStateLock(
      { stateRoot: input.stateRoot, name: 'release-memory-policy' },
      update,
    );
    return;
  }
  await update();
}

/**
 * Preflight DevKit DEV-stand/quick-run ownership on every target Linux unit (and any owned
 * companion `.timer`), stop, disable, unlink, reload systemd, reset-failed, and prune
 * `release-memory.json`. Refuses fail-closed before mutating anything if any unit is foreign.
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
  const stateRoot = options.stateRoot ?? platformPaths.stateRoot;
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
  /* A unit the node still declares a stand with, whose file is already gone: the stand is `missing`. */
  const declaredUnits = await declaredDevStandUnits(policyDir);
  const alreadyGone: string[] = [];
  const removedStandIds = new Set<string>();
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
      if (declaredUnits.has(unit)) {
        alreadyGone.push(unit);
        continue;
      }
      return {
        status: 'failed',
        detail: `Refused to remove ${unit}: owned unit file not found in ${systemdUnitDir}`,
      };
    }
    if (!isOwnedLinuxUnit(read.bytes)) {
      return {
        status: 'failed',
        detail: `Refused to remove foreign unit ${unit}: missing DevKit DEV-stand or quick-run ownership`,
      };
    }
    const ownership = parseDevStandOwnership(read.bytes);
    if (ownership) removedStandIds.add(ownership.id);
    verifiedUnits.push(unit);
    verifiedPaths.push(unitPath);
  }

  const removedSet = new Set([...verifiedUnits, ...alreadyGone]);
  const memoryRefusal = await preflightReleaseMemoryRemoval({
    policyDir,
    removedUnits: removedSet,
  });
  if (memoryRefusal) {
    return { status: 'failed', detail: memoryRefusal };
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
      await pruneReleaseMemoryUnits({
        policyDir,
        stateRoot,
        removedUnits: removedSet,
      });
    } catch (policyError) {
      return {
        status: 'failed',
        detail: `Units removed, but failed to update ${RELEASE_MEMORY_FILE}: ${policyError instanceof Error ? policyError.message : String(policyError)}`,
      };
    }
    try {
      await withdrawRemovedDevStands({
        policyDir,
        stateRoot,
        systemdUnitDir,
        removedUnits: removedSet,
        removedStandIds,
      });
    } catch (policyError) {
      return {
        status: 'failed',
        detail: `Units removed, but failed to update ${NODE_DEV_STANDS_POLICY_FILE}: ${policyError instanceof Error ? policyError.message : String(policyError)}`,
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
        detail: `Refused to delete foreign LaunchAgent ${validated.label}: missing DevKit DEV-stand or quick-run ownership`,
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
