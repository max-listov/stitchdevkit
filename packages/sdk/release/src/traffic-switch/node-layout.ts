import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { machineFolders } from '../../../src/devkit-folders.ts';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';

/**
 * Where the node's traffic switch lives and how systemd runs it.
 *
 * systemd owns the listening socket (`devkit-switch.socket`) and the control socket
 * (`devkit-switch-control.socket`, born with its group and mode) and hands both to the service, so
 * neither closes while a process of the switch comes or goes. An update is a reload: the running switch starts the binary now at its
 * path on the same sockets, and leaves only once the successor serves (`Type=notify`, the
 * successor announced as `MAINPID=`), so no request waits for a process to exit. A restart stays
 * the recovery path, and its pause is the old process's drain. The service runs as a dynamic,
 * unprivileged user inside a sandbox; systemd gives it its state directory (`StateDirectory=`).
 */

const TRAFFIC_SWITCH_UNIT = 'devkit-switch';
/** Environment variable set on managed systemd units when the node declares a traffic switch. */
export const TRAFFIC_SWITCH_ADDRESS_ENV = 'DEVKIT_TRAFFIC_SWITCH_ADDRESS';

/**
 * The one `ListenStream=` address, on the loopback interface: the switch trusts the forwarding
 * headers of whoever reaches it, so only the node's front proxy may. One address, because the
 * switch serves one public socket.
 */
export const ListenAddressSchema = z
  .string()
  .refine(
    isLoopbackAddress,
    'a listen address is a loopback <127.x.x.x>:<port> or [::1]:<port>; the switch sits behind the front proxy',
  )
  .refine((value) => {
    const port = value.slice(value.lastIndexOf(':') + 1);
    return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65_535;
  }, 'a listen port is 1-65535');

/** Whether `host:port` names the loopback interface: 127.0.0.0/8 or [::1]. */
export function isLoopbackAddress(address: string): boolean {
  const colon = address.lastIndexOf(':');
  if (colon < 0) return false;
  const host = address.slice(0, colon);
  return host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
}

/**
 * The ranges a target network must lie inside: the private and the link-local ranges of each
 * family, which no router forwards to the internet. The declaration exists so that neither a target
 * nor a health check leaves the node's own networks, so a public address, the whole network
 * (`0.0.0.0/0`, `::/0`) or a mapped IPv4 address (`::ffff:0:0/96`) is refused, however narrow.
 */
const TARGET_NETWORK_RANGES: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']> = [
  ['10.0.0.0', 8, 'ipv4'], // RFC 1918
  ['172.16.0.0', 12, 'ipv4'], // RFC 1918
  ['192.168.0.0', 16, 'ipv4'], // RFC 1918
  ['100.64.0.0', 10, 'ipv4'], // RFC 6598, shared address space
  ['169.254.0.0', 16, 'ipv4'], // RFC 3927, link-local
  ['fc00::', 7, 'ipv6'], // RFC 4193, unique local
  ['fe80::', 10, 'ipv6'], // RFC 4291, link-local
];

/**
 * An IPv4 or IPv6 address, or one with a prefix length up to its family's width, written without
 * leading zeros or a zone (`%eth0`, which `IPAddressAllow=` refuses), that lies inside one of
 * `TARGET_NETWORK_RANGES` and is no wider than that range.
 */
function isNetwork(value: string): boolean {
  const [address = '', prefix, extra] = value.split('/');
  const family = isIP(address);
  if (family === 0 || extra !== undefined || address.includes('%')) return false;
  const width = family === 4 ? 32 : 128;
  if (prefix !== undefined && !/^[1-9]\d{0,2}$/.test(prefix)) return false;
  const length = prefix === undefined ? width : Number(prefix);
  if (length > width) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  return TARGET_NETWORK_RANGES.some(([base, rangePrefix, rangeType]) => {
    if (rangeType !== type || length < rangePrefix) return false;
    const range = new BlockList();
    range.addSubnet(base, rangePrefix, rangeType);
    return range.check(address, type);
  });
}

/**
 * That the node runs the switch, and on which addresses: the setting `traffic-switch`. Without it
 * no switch unit exists on the node; taking it back removes them.
 */
export const TrafficSwitchNodePolicySchema = z.strictObject({
  listen: ListenAddressSchema,
  /** A group allowed to use the control socket besides root; root alone when absent. */
  controlGroup: z
    .string()
    .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
    .optional(),
  /**
   * How long a process that stops or handed over finishes the requests it has, and when streams
   * and WebSockets get their end; the switch's own default (30 s) when absent.
   */
  shutdownTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  /**
   * Networks the switch may reach besides loopback (`IPAddressAllow=`), for targets on another
   * private or link-local address (`TARGET_NETWORK_RANGES`); none when absent, so neither a target
   * nor a health check leaves the node.
   */
  targetNetworks: z
    .array(
      z
        .string()
        .refine(
          isNetwork,
          'an address or a network inside a private or link-local range (10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16, fc00::/7, fe80::/10), without a zone',
        ),
    )
    .optional(),
});
export type TrafficSwitchNodePolicy = z.infer<typeof TrafficSwitchNodePolicySchema>;

export interface TrafficSwitchNodeLayout {
  /** Root directory this layout was resolved against (`/` on the live host). */
  readonly targetRoot?: string;
  /** The unit name: `<unit>.socket`, `<unit>-control.socket` and `<unit>.service`. */
  readonly unit: string;
  /** Where the settings of the node lie; `traffic-switch` among them says that it runs the switch. */
  readonly settingsDirectory: string;
  readonly binary: string;
  readonly unitDirectory: string;
  readonly socketUnitFile: string;
  readonly controlSocketUnitFile: string;
  readonly serviceUnitFile: string;
  /**
   * Where a reader of this root asks the switch: the runtime control socket under `targetRoot`, so
   * a layout resolved against another root never reaches the switch the machine itself runs.
   */
  readonly controlSocket: string;
  /**
   * The control socket as systemd and the service see it at runtime, `/run/<unit>/control.sock`
   * whatever the root: the path the rendered units name.
   */
  readonly runtimeControlSocket: string;
  /** The state file as root on the node sees it, in the directory systemd keeps for the service. */
  readonly stateFile: string;
}

/**
 * The layout on a node rooted at `targetRoot`, or at the root every command of this process works
 * under (`nodeTargetRoot`), so a run that was given a node of its own never reaches the switch of the
 * machine. A test names its own unit and its own directory for the units systemd reads at runtime.
 */
export function trafficSwitchNodeLayout(
  input: { targetRoot?: string; unit?: string; unitDirectory?: string } = {},
): TrafficSwitchNodeLayout {
  const targetRoot = nodeTargetRoot({ targetRoot: input.targetRoot });
  const unit = input.unit ?? TRAFFIC_SWITCH_UNIT;
  const unitDirectory =
    input.unitDirectory ?? path.join(targetRoot, 'etc/systemd/system');
  const runtimeControlSocket = path.join('/run', unit, 'control.sock');
  return {
    targetRoot,
    unit,
    settingsDirectory: machineFolders(targetRoot).config,
    binary: path.join(targetRoot, 'usr/local/lib/stitchdevkit/traffic-switch', unit),
    unitDirectory,
    socketUnitFile: path.join(unitDirectory, `${unit}.socket`),
    controlSocketUnitFile: path.join(unitDirectory, `${unit}-control.socket`),
    serviceUnitFile: path.join(unitDirectory, `${unit}.service`),
    controlSocket: path.join(targetRoot, runtimeControlSocket),
    runtimeControlSocket,
    stateFile: path.join(targetRoot, 'var/lib', unit, 'state.json'),
  };
}

/** The socket unit: systemd binds the declared address and keeps it through restarts. */
export function renderTrafficSwitchSocketUnit(
  layout: TrafficSwitchNodeLayout,
  policy: TrafficSwitchNodePolicy,
): string {
  return [
    '[Unit]',
    'Description=DevKit traffic switch listening socket',
    '',
    '[Socket]',
    `ListenStream=${policy.listen}`,
    'FileDescriptorName=http',
    'Backlog=4096',
    'NoDelay=true',
    `Service=${layout.unit}.service`,
    '',
    '[Install]',
    'WantedBy=sockets.target',
    '',
  ].join('\n');
}

/**
 * The control socket unit: systemd creates the socket with its owner, group and mode before any
 * process could reach it, keeps it through restarts and reloads, so an operation sent while a
 * process comes or goes waits in its queue instead of failing.
 */
export function renderTrafficSwitchControlSocketUnit(
  layout: TrafficSwitchNodeLayout,
  policy: TrafficSwitchNodePolicy,
): string {
  return [
    '[Unit]',
    'Description=DevKit traffic switch control socket',
    '',
    '[Socket]',
    `ListenStream=${layout.runtimeControlSocket}`,
    'FileDescriptorName=control',
    'SocketUser=root',
    `SocketGroup=${policy.controlGroup ?? 'root'}`,
    'SocketMode=0660',
    'DirectoryMode=0755',
    'RemoveOnStop=yes',
    `Service=${layout.unit}.service`,
    '',
    '[Install]',
    'WantedBy=sockets.target',
    '',
  ].join('\n');
}

/**
 * The service unit: notified readiness, a reload that hands the sockets to a successor, no
 * privilege, a read-only system, no home, no devices, no other process visible, only loopback (and
 * the declared target networks) reachable, and no start limit, because a recovery restarts it on
 * purpose. `systemd-analyze security` rates it 0.9; what it still counts is named in
 * docs/architecture/traffic-switch.md.
 */
export function renderTrafficSwitchServiceUnit(
  layout: TrafficSwitchNodeLayout,
  policy: TrafficSwitchNodePolicy,
): string {
  return [
    '[Unit]',
    'Description=DevKit traffic switch',
    `Requires=${layout.unit}.socket ${layout.unit}-control.socket`,
    `After=${layout.unit}.socket ${layout.unit}-control.socket network.target`,
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    'Type=notify',
    'NotifyAccess=main',
    [
      `ExecStart=${layout.binary}`,
      `--control ${layout.runtimeControlSocket}`,
      `--state %S/${layout.unit}/state.json`,
      ...(policy.shutdownTimeoutMs
        ? [`--shutdown-timeout ${policy.shutdownTimeoutMs}ms`]
        : []),
    ].join(' '),
    /* The control socket belongs to root and the control group: the reload asks it as root. */
    `ExecReload=+${layout.binary} handover --control ${layout.runtimeControlSocket}`,
    'Restart=on-failure',
    'RestartSec=1',
    `TimeoutStopSec=${Math.ceil((policy.shutdownTimeoutMs ?? 30_000) / 1000) + 15}`,
    'DynamicUser=yes',
    `StateDirectory=${layout.unit}`,
    'CapabilityBoundingSet=',
    'AmbientCapabilities=',
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes',
    'ProtectControlGroups=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
    'IPAddressDeny=any',
    `IPAddressAllow=${['localhost', ...(policy.targetNetworks ?? [])].join(' ')}`,
    'RestrictNamespaces=yes',
    'RestrictRealtime=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'MemoryDenyWriteExecute=yes',
    'SystemCallArchitectures=native',
    'SystemCallFilter=@system-service',
    'SystemCallFilter=~@privileged @resources',
    'SystemCallErrorNumber=EPERM',
    'PrivateUsers=yes',
    'ProtectProc=invisible',
    'ProcSubset=pid',
    'UMask=0077',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

/** All three systemd units rendered from `policy`, in the order the installer writes them. */
export function renderTrafficSwitchUnits(
  layout: TrafficSwitchNodeLayout,
  policy: TrafficSwitchNodePolicy,
): ReadonlyArray<{
  readonly unit: string;
  readonly file: string;
  readonly text: string;
}> {
  return [
    {
      unit: `${layout.unit}.socket`,
      file: layout.socketUnitFile,
      text: renderTrafficSwitchSocketUnit(layout, policy),
    },
    {
      unit: `${layout.unit}-control.socket`,
      file: layout.controlSocketUnitFile,
      text: renderTrafficSwitchControlSocketUnit(layout, policy),
    },
    {
      unit: `${layout.unit}.service`,
      file: layout.serviceUnitFile,
      text: renderTrafficSwitchServiceUnit(layout, policy),
    },
  ];
}
