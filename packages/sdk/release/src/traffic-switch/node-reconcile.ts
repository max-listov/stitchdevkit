import { readFile } from 'node:fs/promises';
import { FileDigestNonRegularError, fileSha256OrNull } from '../../../src/file-sha256.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { readTrafficSwitchNodePolicy } from './node-install.ts';
import { renderTrafficSwitchUnits, type TrafficSwitchNodeLayout } from './node-layout.ts';
import {
  readTrafficSwitchSocketState,
  TrafficSwitchInstallRefusal,
} from './node-systemctl.ts';

type TrafficSwitchDriftReason =
  | 'declaration-unreadable'
  | 'installed-without-declaration'
  | 'not-installed'
  | 'version-differs'
  | 'unit-unreadable'
  | 'unit-missing'
  | 'unit-changed'
  | 'socket-inactive';

type TrafficSwitchDrift =
  | { readonly status: 'current' }
  | {
      readonly status: 'drifted';
      readonly reason: TrafficSwitchDriftReason;
      readonly detail: string;
      readonly needsAsset: boolean;
    };

/**
 * Compare the node's traffic-switch declaration with the installed binary, rendered units and
 * systemd socket activation state. Read-only: never writes files or asks systemd when neither a
 * declaration nor any switch file exists.
 */
export async function assessTrafficSwitchDrift(input: {
  layout: TrafficSwitchNodeLayout;
  /** Signed `SHA256SUMS` digest of the switch binary for this machine, or `null` when absent. */
  expectedSha256: string | null;
  socketState?: (socketUnit: string, signal?: AbortSignal) => Promise<string | null>;
  signal?: AbortSignal;
}): Promise<TrafficSwitchDrift> {
  const { layout, expectedSha256, signal } = input;
  signal?.throwIfAborted();
  let policy: Awaited<ReturnType<typeof readTrafficSwitchNodePolicy>>;
  try {
    policy = await readTrafficSwitchNodePolicy(layout.policyFile);
  } catch (error) {
    if (!(error instanceof TrafficSwitchInstallRefusal)) throw error;
    return {
      status: 'drifted',
      reason: 'declaration-unreadable',
      detail: 'traffic switch declaration is unreadable',
      needsAsset: false,
    };
  }
  if (policy === null) {
    const files = [
      layout.binary,
      layout.socketUnitFile,
      layout.controlSocketUnitFile,
      layout.serviceUnitFile,
    ];
    const present = await Promise.all(
      files.map(async (file) => (await lstatOrNull(file)) !== null),
    );
    return present.some(Boolean)
      ? {
          status: 'drifted',
          reason: 'installed-without-declaration',
          detail: 'traffic switch is installed without a declaration',
          needsAsset: false,
        }
      : { status: 'current' };
  }
  const binaryStat = await lstatOrNull(layout.binary);
  if (binaryStat === null) {
    return {
      status: 'drifted',
      reason: 'not-installed',
      detail: 'declared traffic switch is not installed',
      needsAsset: true,
    };
  }
  if (expectedSha256 !== null) {
    let actualSha256: string | null;
    try {
      actualSha256 = await fileSha256OrNull(layout.binary, {
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof FileDigestNonRegularError) {
        return {
          status: 'drifted',
          reason: 'version-differs',
          detail: 'installed traffic switch differs from the signed release asset',
          needsAsset: true,
        };
      }
      throw error;
    }
    if (actualSha256 === null) {
      return {
        status: 'drifted',
        reason: 'not-installed',
        detail: 'declared traffic switch is not installed',
        needsAsset: true,
      };
    }
    if (actualSha256 !== expectedSha256) {
      return {
        status: 'drifted',
        reason: 'version-differs',
        detail: 'installed traffic switch differs from the signed release asset',
        needsAsset: true,
      };
    }
  }
  for (const unit of renderTrafficSwitchUnits(layout, policy)) {
    signal?.throwIfAborted();
    let current: Buffer | null;
    try {
      current = await orNullWhenAbsent(() => readFile(unit.file));
    } catch {
      // tolerates: an unreadable unit file (e.g. directory or permissions); applyTrafficSwitchNode surfaces traffic-switch-unit-unreadable before writing anything.
      return {
        status: 'drifted',
        reason: 'unit-unreadable',
        detail: 'a traffic switch unit file cannot be read',
        needsAsset: false,
      };
    }
    if (current === null) {
      return {
        status: 'drifted',
        reason: 'unit-missing',
        detail: 'traffic switch units are not installed',
        needsAsset: false,
      };
    }
    if (!current.equals(Buffer.from(unit.text))) {
      return {
        status: 'drifted',
        reason: 'unit-changed',
        detail: 'traffic switch units differ from the declaration',
        needsAsset: false,
      };
    }
  }
  const checkSocket = input.socketState ?? readTrafficSwitchSocketState;
  const states = await Promise.all(
    [`${layout.unit}.socket`, `${layout.unit}-control.socket`].map((unit) =>
      checkSocket(unit, signal),
    ),
  );
  if (states.some((state) => state !== null && state !== 'active')) {
    return {
      status: 'drifted',
      reason: 'socket-inactive',
      detail: 'declared traffic switch sockets are not active',
      needsAsset: false,
    };
  }
  return { status: 'current' };
}
