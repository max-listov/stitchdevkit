import { expect } from 'bun:test';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { HostAppFailureEvent } from '../src/host-apps/contract-events.ts';
import { syncHostAppFailureEventBindings } from '../src/host-apps/failure-events.ts';
import { probeFailureCapture } from './fixtures/real-systemd-failure-events.ts';
import {
  activateProbeRelease,
  prepareProbeRelease,
  probeDeployment,
  probeReport,
  unitProperty,
} from './fixtures/real-systemd-release.ts';

/*
 * A server that stops by itself on SIGTERM and exits 143 — as a Next.js server does — on the
 * host's real systemd, with the node's own failure capture bound to its unit. Its unit declares
 * 143 (`SuccessExitStatus`), so the stop a release asks for is a success and the capture records
 * nothing. The same program in a unit that declares nothing is the terminal failure every release
 * used to write; a program that exits 1 on the same stop stays a failure with the code declared.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd(), needs.command('systemctl')),
);

const FIRST = '2'.repeat(40);
const DECLARED = [130, 143];
const ROLES = [
  { name: 'declared', stopExitCode: 143, successExitCodes: DECLARED },
  { name: 'undeclared', stopExitCode: 143 },
  { name: 'crashes', stopExitCode: 1, successExitCodes: DECLARED },
];

/** What an event says about a stop, as the test compares it. */
type Seen = Pick<
  HostAppFailureEvent,
  'kind' | 'invocationId' | 'serviceResult' | 'exitStatus'
>;

nativeTest(
  'a stop that exits with a declared code records no failure, the same exit undeclared and an exit 1 do',
  async () => {
    const parent = await roots.under('/run', 'devkit-probe-runtime-');
    const probe = `devkit-probe-${crypto.randomUUID().slice(0, 8)}`;
    const deployment = await probeDeployment(parent, probe, ROLES);
    const units = ROLES.map((role) => deployment.unitOf(role.name));
    await adoptProbeUnits(units);
    try {
      const context = await prepareProbeRelease(deployment, FIRST);
      /* The capture is bound before the units start, so each start is an event of its own. */
      const capture = await probeFailureCapture({ parent, deployment, sha: FIRST });
      await syncHostAppFailureEventBindings({
        catalogFile: capture.catalogFile,
        targetRoot: '/',
        captureExecutable: capture.capture,
      });
      await activateProbeRelease(deployment, context);
      for (const role of ROLES)
        await until(
          async () => (await probeReport(deployment, role.name, FIRST)) !== null,
          30_000,
          `${role.name} installed its SIGTERM handler and reported`,
        );
      expect(await unitProperty(deployment.unitOf('declared'), 'SuccessExitStatus')).toBe(
        '130 143',
      );
      expect(await unitProperty(deployment.unitOf('crashes'), 'SuccessExitStatus')).toBe(
        '130 143',
      );
      expect(
        await unitProperty(deployment.unitOf('undeclared'), 'SuccessExitStatus'),
      ).toBe('');
      const invocations = new Map<string, string>();
      for (const role of ROLES)
        invocations.set(
          role.name,
          await unitProperty(deployment.unitOf(role.name), 'InvocationID'),
        );
      const invocationOf = (role: string): string => {
        const id = invocations.get(role);
        if (!id) throw new Error(`${role} has no invocation`);
        return id;
      };

      /* What a release does to the old process: `systemctl stop`, which returns once ExecStopPost ran. */
      await requireProcess(['systemctl', 'stop', '--', ...units], '/');

      const eventsOf = async (role: string): Promise<HostAppFailureEvent[]> => {
        const slice = await capture.events.readSlice(capture.selectorOf(role), 100);
        if (slice.status !== 'ok') throw new Error(`${role}: slice ${slice.status}`);
        return slice.events;
      };
      const summary = (events: HostAppFailureEvent[]): Seen[] =>
        events.map((event) => ({
          kind: event.kind,
          invocationId: event.invocationId,
          serviceResult: event.serviceResult,
          exitStatus: event.exitStatus,
        }));
      const started = (role: string): Seen => ({
        kind: 'new-invocation',
        invocationId: invocationOf(role),
        serviceResult: null,
        exitStatus: null,
      });

      /* The control: the same exit 143 in a unit that declares nothing is the failure releases wrote. */
      expect(summary(await eventsOf('undeclared'))).toEqual([
        started('undeclared'),
        {
          kind: 'terminal-failure',
          invocationId: invocationOf('undeclared'),
          serviceResult: 'exit-code',
          exitStatus: '143',
        },
      ]);
      /* An exit the role did not declare is a failure whatever it declared. */
      expect(summary(await eventsOf('crashes'))).toEqual([
        started('crashes'),
        {
          kind: 'terminal-failure',
          invocationId: invocationOf('crashes'),
          serviceResult: 'exit-code',
          exitStatus: '1',
        },
      ]);
      /* The declared stop: the capture ran at its start and recorded nothing at its stop. */
      expect(summary(await eventsOf('declared'))).toEqual([started('declared')]);
      expect(await unitProperty(deployment.unitOf('declared'), 'ActiveState')).toBe(
        'inactive',
      );
      expect(await unitProperty(deployment.unitOf('undeclared'), 'ActiveState')).toBe(
        'failed',
      );
    } finally {
      await removeProbeUnits(units);
    }
  },
  300_000,
);
