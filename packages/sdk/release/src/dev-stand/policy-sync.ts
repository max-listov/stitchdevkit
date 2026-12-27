import path from 'node:path';
import { SettingsError } from 'stitchkit/program';
import { statOrNull } from '../../../src/fs-presence.ts';
import type { ReleaseMemorySystemdProbe } from '../node/policy/release-memory-contract.ts';
import type { OutsideQueuePolicy } from '../node/settings/contract.ts';
import { NodeSettingsRefusal, readNodeSettings } from '../node/settings/node-settings.ts';
import { OlderSettingsUnreadable } from '../node/settings/older-copies.ts';
import { NODE_SETTINGS_FILE } from '../node/settings/places.ts';
import { changeStandLists } from '../node/settings/stand-lists.ts';
import { sliceCgroupPath } from '../run/envelope.ts';
import {
  type DevStandDeclaration,
  DevStandRunnerRefusal,
  resolveDevStandRoleUnit,
} from './contract.ts';

/** What registering a stand, or taking it away, did to the lists a run asks before it stops one. */
export interface ReleaseMemorySyncResult {
  status: 'updated' | 'unchanged' | 'skipped';
  path: string;
  reason: string | null;
  warnings: string[];
}

/** Result of verifying that the setting `outside-queue` exempts the stand's slice cgroup path. */
export interface OutsideQueueCheckResult {
  status: 'absent' | 'exempt' | 'warning';
  expectedCgroup: string;
  warning: string | null;
}

/**
 * Put the units of a stand's roles into `pause-stands` or `keep-stands` of the node, by what each role
 * says of its memory, or take them out. Every other unit stays as it is.
 */
export async function syncReleaseMemoryForDevStand(input: {
  action: 'apply' | 'remove';
  declaration: DevStandDeclaration;
  policyDir: string;
  explicitSync: boolean;
  platform?: NodeJS.Platform;
  liveJudge?: {
    systemd?: ReleaseMemorySystemdProbe;
  };
}): Promise<ReleaseMemorySyncResult> {
  const target = path.join(input.policyDir, NODE_SETTINGS_FILE);
  const { id, slice, roles } = input.declaration;
  if (input.platform === 'darwin')
    return {
      status: 'skipped',
      path: target,
      reason: 'non-systemd-platform',
      warnings: [],
    };
  if (!(await statOrNull(input.policyDir))?.isDirectory()) {
    if (input.explicitSync)
      throw new DevStandRunnerRefusal(
        'dev-stand-policy-refused',
        `settings directory ${input.policyDir} does not exist; the stands of "${id}" cannot be listed`,
      );
    return {
      status: 'skipped',
      path: target,
      reason: 'unmanaged-host',
      warnings: [
        `settings directory ${input.policyDir} is absent; the stands of "${id}" are not listed`,
      ],
    };
  }
  try {
    const entries = roles.flatMap((role) =>
      role.memoryPause === undefined
        ? []
        : [
            {
              unit: resolveDevStandRoleUnit(id, role),
              list:
                input.action === 'remove'
                  ? null
                  : role.memoryPause.mode === 'pausable'
                    ? ('pause-stands' as const)
                    : ('keep-stands' as const),
              reason: role.memoryPause.reason,
            },
          ],
    );
    const outcome = await changeStandLists({
      settingsDirectory: input.policyDir,
      entries,
      ...(input.action === 'apply' && entries.length > 0 ? { slice } : {}),
      why: `stand ${id} was ${input.action === 'apply' ? 'registered' : 'removed'}`,
      ...(input.liveJudge?.systemd ? { systemd: input.liveJudge.systemd } : {}),
    });
    return {
      status: outcome.changed.length === 0 ? 'unchanged' : 'updated',
      path: target,
      reason: null,
      warnings: [...outcome.warnings],
    };
  } catch (error) {
    if (
      error instanceof SettingsError ||
      error instanceof NodeSettingsRefusal ||
      error instanceof OlderSettingsUnreadable
    )
      throw new DevStandRunnerRefusal('dev-stand-policy-refused', error.message, {
        cause: error,
      });
    throw error;
  }
}

/**
 * Verify that the setting `outside-queue` (when it is set) exempts `sliceCgroupPath(slice)`
 * (for example `dev.slice/dev-stands.slice`, without a leading `/`).
 */
export async function checkOutsideQueueForDevStand(input: {
  slice: string;
  policyDir: string;
  platform?: NodeJS.Platform;
}): Promise<OutsideQueueCheckResult> {
  const expectedCgroup = sliceCgroupPath(input.slice);
  if (input.platform === 'darwin') {
    return { status: 'absent', expectedCgroup, warning: null };
  }
  let policy: OutsideQueuePolicy | undefined;
  try {
    policy = readNodeSettings(input.policyDir, (settings) => settings['outside-queue']);
  } catch (error) {
    if (!(error instanceof NodeSettingsRefusal)) throw error;
    return {
      status: 'warning',
      expectedCgroup,
      warning: `${error.message}; ensure exemptCgroups of outside-queue includes "${expectedCgroup}"`,
    };
  }
  if (policy === undefined) return { status: 'absent', expectedCgroup, warning: null };
  const exempt = policy.exemptCgroups ?? [];
  const covered = exempt.some(
    (prefix) => expectedCgroup === prefix || expectedCgroup.startsWith(`${prefix}/`),
  );
  if (covered) {
    return { status: 'exempt', expectedCgroup, warning: null };
  }
  const malformedMatches = exempt.filter(
    (entry) =>
      entry.startsWith('/') ||
      entry === input.slice ||
      entry === `/${input.slice}` ||
      entry === `/${expectedCgroup}`,
  );
  const malformedHint =
    malformedMatches.length > 0
      ? ` (found non-matching entry ${malformedMatches.map((entry) => JSON.stringify(entry)).join(', ')} — systemd cgroup paths omit any leading "/" and expand parent slices)`
      : '';
  return {
    status: 'warning',
    expectedCgroup,
    warning: `the setting outside-queue does not exempt "${expectedCgroup}" in exemptCgroups${malformedHint}; add "${expectedCgroup}" so DEV stand activity is not flagged as outside-queue load`,
  };
}
