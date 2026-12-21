import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { devkitVersion } from '../../../src/devkit-version.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import type { HostAppsCatalog } from '../host-apps/contract.ts';
import type { NginxEffectiveConfig } from '../node/nginx/nginx-effective-config.ts';
import {
  TrafficSwitchFailure,
  TrafficSwitchRefusal,
  trafficSwitchClient,
} from './client.ts';
import { readTrafficSwitchNodePolicy } from './node-install.ts';
import {
  isLoopbackAddress,
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from './node-layout.ts';
import { auditTrafficSwitchParity } from './node-parity.ts';
import {
  TRAFFIC_SWITCH_NODE_REPORT_SCHEMA,
  type TrafficSwitchNodeReport,
  TrafficSwitchNodeReportSchema,
} from './node-report.ts';
import {
  hostTrafficSwitchServiceProbe,
  probeTrafficSwitchUnits,
  type TrafficSwitchServiceProbe,
  trafficSwitchCrashLooping,
} from './node-service-state.ts';
import {
  type ExpectedSwitchService,
  switchRouteViews,
  switchServiceFindings,
} from './node-services.ts';
import {
  readTrafficSwitchSocketState,
  TrafficSwitchInstallRefusal,
} from './node-systemctl.ts';

async function commandLine(argv: [string, ...string[]]): Promise<string | null> {
  const outcome = await runFiniteCommand({
    argv,
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: 5_000,
    // tolerates: a command that is not on this machine; a socket state it leaves null is the finding systemd-unreadable, a version it leaves null is reported as null.
  }).catch(() => null);
  return outcome === null ? null : commandText(outcome, 'stdout', { trim: true });
}

/** Ask the switch, never throwing: an answer that is not the contract is a finding. */
/** What a switch that was asked answered: never `not-asked`, which is the report of a switch nobody asked. */
type AskedSwitchAnswer = Exclude<
  TrafficSwitchNodeReport['answer'],
  { status: 'not-asked' }
>;

async function ask(layout: TrafficSwitchNodeLayout): Promise<AskedSwitchAnswer> {
  try {
    return {
      status: 'answering',
      switch: await trafficSwitchClient({ socketPath: layout.controlSocket }).status(),
    };
  } catch (error) {
    if (error instanceof TrafficSwitchFailure)
      return { status: error.code, detail: error.message };
    if (error instanceof TrafficSwitchRefusal)
      return { status: 'refused', detail: error.message };
    throw error;
  }
}

export async function inspectTrafficSwitchNode(
  input: {
    layout?: TrafficSwitchNodeLayout;
    devkitVersion?: string;
    /** `systemctl is-active <socket unit>`, replaced where a test has no systemd. */
    socketState?: (socketUnit: string) => Promise<string | null>;
    /** `systemctl show` of the service, replaced where a test has no systemd. */
    serviceState?: TrafficSwitchServiceProbe;
    /** The services the node's routes expect of a switch listening on `listen`; none when absent. */
    expectedServices?: (listen: string) => Promise<readonly ExpectedSwitchService[]>;
    /** The configuration nginx serves, used for upstream alias resolution and `nginx <-> devkit-switch` parity. */
    effectiveNginx?: () => Promise<NginxEffectiveConfig>;
    /** Optional catalog reader for orphaned/legacy switch service detection during parity audit. */
    catalog?: () => Promise<HostAppsCatalog | null>;
  } = {},
): Promise<TrafficSwitchNodeReport> {
  const layout = input.layout ?? trafficSwitchNodeLayout();
  const version = input.devkitVersion ?? devkitVersion();
  const findings: TrafficSwitchNodeReport['findings'] = [];
  let declared = false;
  try {
    declared = (await readTrafficSwitchNodePolicy(layout.policyFile)) !== null;
  } catch (error) {
    if (!(error instanceof TrafficSwitchInstallRefusal)) throw error;
    findings.push('declaration-unreadable');
  }
  const installed = (await lstatOrNull(layout.binary)) !== null;
  const unitPresent = (await lstatOrNull(layout.serviceUnitFile)) !== null;
  if (
    !declared &&
    !findings.includes('declaration-unreadable') &&
    !installed &&
    !unitPresent
  )
    return TrafficSwitchNodeReportSchema.parse({
      schema: TRAFFIC_SWITCH_NODE_REPORT_SCHEMA,
      declared,
      installed,
      devkitVersion: version,
      binaryVersion: null,
      socketActive: null,
      restarts: null,
      serviceState: null,
      answer: { status: 'not-asked' },
      findings,
      services: [],
      routes: { status: 'not-asked' },
    });
  if (!declared && (installed || unitPresent))
    findings.push('installed-without-declaration');
  if (declared && !installed) findings.push('not-installed');
  const socketUnits = [`${layout.unit}.socket`, `${layout.unit}-control.socket`];
  let states: (string | null)[];
  let service: Awaited<ReturnType<TrafficSwitchServiceProbe>> | null;
  if (input.socketState === undefined && input.serviceState === undefined) {
    const probed = await probeTrafficSwitchUnits({
      sockets: socketUnits,
      service: installed ? `${layout.unit}.service` : null,
    });
    states = probed.socketStates;
    service = probed.service;
  } else {
    const socketState =
      input.socketState ??
      ((socketUnit: string) => readTrafficSwitchSocketState(socketUnit));
    states = await Promise.all(socketUnits.map(socketState));
    // tolerates: systemd that cannot be asked; the state is null and the finding systemd-unreadable, never a count of zero.
    service = installed
      ? await (input.serviceState ?? hostTrafficSwitchServiceProbe())(
          `${layout.unit}.service`,
        ).catch((error: unknown) => {
          if (error instanceof TrafficSwitchInstallRefusal) return null;
          throw error;
        })
      : null;
  }
  const socketActive = states.includes(null)
    ? null
    : states.every((state) => state === 'active');
  if (declared && socketActive === false) findings.push('socket-inactive');
  if (socketActive === null || (installed && service === null))
    findings.push('systemd-unreadable');
  if (service !== null && trafficSwitchCrashLooping(service))
    findings.push('crash-looping');
  const answer = await ask(layout);
  if (declared && answer.status !== 'answering') findings.push('not-answering');
  if (answer.status === 'answering' && !isLoopbackAddress(answer.switch.listen))
    findings.push('listens-beyond-loopback');
  if (answer.status === 'answering' && answer.switch.stateUnreadable !== null)
    findings.push('state-unreadable');
  const binaryVersion =
    answer.status === 'answering'
      ? answer.switch.version
      : installed
        ? await commandLine([layout.binary, '--version'])
        : null;
  if (declared && binaryVersion !== null && binaryVersion !== version)
    findings.push('version-differs');
  const { services, routes, parity } = await routesOfSwitch(answer, input, findings);
  return TrafficSwitchNodeReportSchema.parse({
    schema: TRAFFIC_SWITCH_NODE_REPORT_SCHEMA,
    declared,
    installed,
    devkitVersion: version,
    binaryVersion: binaryVersion || null,
    socketActive,
    restarts: service?.restarts ?? null,
    serviceState: service?.activeState || null,
    answer,
    findings,
    services,
    ...(parity !== undefined ? { parity } : {}),
    routes,
  });
}

/** The routes the node expects of an answering switch, their findings and what the switch holds for each. */
async function routesOfSwitch(
  answer: AskedSwitchAnswer,
  input: Pick<
    Parameters<typeof inspectTrafficSwitchNode>[0] & object,
    'expectedServices' | 'effectiveNginx' | 'catalog'
  >,
  findings: TrafficSwitchNodeReport['findings'],
): Promise<Pick<TrafficSwitchNodeReport, 'services' | 'routes' | 'parity'>> {
  if (!input.expectedServices) return { services: [], routes: { status: 'not-asked' } };
  if (answer.status !== 'answering')
    return {
      services: [],
      routes: {
        status: 'unavailable',
        reason: 'switch-not-answering',
        detail: answer.detail,
      },
    };
  let expected: readonly ExpectedSwitchService[];
  try {
    expected = await input.expectedServices(answer.switch.listen);
  } catch (error) {
    // tolerates: a route registry or catalog that cannot be read; which services are owed is unknown, and that is the finding services-unreadable.
    findings.push('services-unreadable');
    return {
      services: [],
      routes: {
        status: 'unavailable',
        reason: 'routes-unreadable',
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
  let nginx: string | undefined;
  if (input.effectiveNginx) {
    const effective = await input.effectiveNginx();
    if (effective.status === 'ok') nginx = effective.text;
    else if (expected.some((one) => one.upstreamAlias)) findings.push('nginx-unreadable');
  }
  const catalog = input.catalog
    ? // tolerates: unreadable catalog is already diagnosed by expectedServices; parity degrades gracefully.
      await input.catalog().catch(() => null)
    : undefined;
  const parity =
    nginx !== undefined || catalog !== undefined
      ? auditTrafficSwitchParity({
          status: answer.switch,
          ...(catalog !== undefined ? { catalog } : {}),
          ...(nginx !== undefined ? { effectiveNginxText: nginx } : {}),
        })
      : undefined;
  return {
    services: switchServiceFindings(answer.switch, expected, nginx),
    ...(parity !== undefined ? { parity } : {}),
    routes: { status: 'observed', items: switchRouteViews(answer.switch, expected) },
  };
}
