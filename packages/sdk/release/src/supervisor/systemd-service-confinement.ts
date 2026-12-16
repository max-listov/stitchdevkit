import type {
  SystemdIsolation,
  SystemdIsolationSetting,
} from '../contract/systemd-isolation.ts';
import {
  type SystemdManagedPolicy,
  systemdMemoryHighBytes,
} from '../contract/systemd-policy.ts';
import { encodeSystemdAbsolutePath } from './systemd-unit-values.ts';

/**
 * The throttle, in the unit the declaration chose.
 *
 * `memory-max` keeps the megabyte form it was always rendered in, so a unit
 * that declares no headroom produces the same bytes it did before the field
 * could say anything else. A declared percentage renders exact bytes: rounding
 * a fraction of a megabyte back into megabytes would move the throttle away
 * from what was declared, and the effective-state check compares the number
 * systemd reports against the number the declaration computed.
 */
function renderMemoryHigh(policy: SystemdManagedPolicy, memoryMb: number): string {
  if (policy.memoryHigh === 'memory-max') return `${memoryMb}M`;
  return String(systemdMemoryHighBytes(policy.memoryHigh, memoryMb * 1_048_576));
}

/** What the profile holds without exception, whatever the declaration relaxes. */
const ALWAYS_HELD: readonly string[] = [
  'NoNewPrivileges=true',
  'PrivateTmp=true',
  'ProtectSystem=strict',
  'RestrictSUIDSGID=true',
  'RestrictRealtime=true',
  'LockPersonality=true',
  'ProtectHostname=true',
];

/**
 * The default sandbox, setting by setting. `MemoryDenyWriteExecute` is not in it: the JavaScript
 * engines a unit runs compile to executable memory, and the setting kills them at their first
 * function. A refused system call answers `EPERM` instead of killing the process, so a runtime
 * that tries a newer interface (`io_uring`) falls back to the one it had before.
 */
const SYSTEMD_ISOLATION_PROFILE: Readonly<
  Record<SystemdIsolationSetting, readonly string[]>
> = {
  home: ['ProtectHome=read-only'],
  devices: ['PrivateDevices=true'],
  kernel: [
    'ProtectKernelTunables=true',
    'ProtectKernelModules=true',
    'ProtectKernelLogs=true',
    'ProtectControlGroups=true',
    'ProtectClock=true',
  ],
  namespaces: ['RestrictNamespaces=true'],
  'system-calls': [
    'SystemCallArchitectures=native',
    'SystemCallFilter=@system-service',
    'SystemCallErrorNumber=EPERM',
  ],
  'address-families': ['RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK'],
  capabilities: ['CapabilityBoundingSet=', 'AmbientCapabilities='],
  processes: ['ProtectProc=invisible'],
};

/** The sandbox lines of a unit: the profile, less what the declaration relaxed by name. */
export function renderIsolationProfile(
  isolation: SystemdIsolation | undefined,
): string[] {
  const relaxed = new Set<string>(isolation?.relax.map((entry) => entry.setting) ?? []);
  return [
    ...ALWAYS_HELD,
    ...Object.entries(SYSTEMD_ISOLATION_PROFILE).flatMap(([setting, lines]) =>
      relaxed.has(setting) ? [] : lines,
    ),
  ];
}

/**
 * The confinement and the limits every revision-bound service of a deployment carries, a role's and a
 * scheduled run's alike: one rendering, so a run cannot leave the policy its application declares.
 */
export function renderServiceConfinement(input: {
  policy: SystemdManagedPolicy | undefined;
  /** What sits between the kill policy and the limits: a role's stop window and the codes it stops with. */
  afterKill: readonly string[];
  memoryMb: number;
  cpuPercent: number;
  stateRoot: string;
  directories: readonly string[];
  log: { namespace: string } | { file: string } | 'journal';
}): string[] {
  const { policy, log } = input;
  return [
    'KillSignal=SIGTERM',
    ...(policy ? [`KillMode=${policy.killMode}`, `OOMPolicy=${policy.oomPolicy}`] : []),
    ...input.afterKill,
    ...(policy ? [`MemoryHigh=${renderMemoryHigh(policy, input.memoryMb)}`] : []),
    `MemoryMax=${input.memoryMb}M`,
    ...(policy?.memorySwap === 'disabled' ? ['MemorySwapMax=0'] : []),
    `CPUQuota=${input.cpuPercent}%`,
    ...(policy ? [`TasksMax=${policy.tasksMax}`] : []),
    ...renderIsolationProfile(policy?.isolation),
    `ReadWritePaths=${encodeSystemdAbsolutePath(input.stateRoot, 'ReadWritePaths')}`,
    ...input.directories.map(
      (target) => `ReadWritePaths=${encodeSystemdAbsolutePath(target, 'ReadWritePaths')}`,
    ),
    ...(log === 'journal'
      ? ['StandardOutput=journal', 'StandardError=journal']
      : 'namespace' in log
        ? [
            `LogNamespace=${log.namespace}`,
            'StandardOutput=journal',
            'StandardError=journal',
          ]
        : [
            `StandardOutput=append:${encodeSystemdAbsolutePath(log.file, 'StandardOutput')}`,
            `StandardError=append:${encodeSystemdAbsolutePath(log.file, 'StandardError')}`,
          ]),
  ];
}
