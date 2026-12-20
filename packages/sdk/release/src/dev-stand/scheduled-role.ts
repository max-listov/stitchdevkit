import { SystemdScheduledRunSchema } from '../contract/systemd-schedule.ts';
import { renderScheduleDirectives } from '../supervisor/systemd-schedule-directives.ts';
import { encodeScalar } from '../supervisor/systemd-unit-values.ts';
import type { DevStandRole } from './contract.ts';

/**
 * A DEV stand role that has no process between its runs, on the code a release's scheduled role
 * runs on: its service is a `oneshot` systemd starts on the schedule (the same directives, so an
 * interval counts from boot and from the last run, and a calendar instant missed while the node
 * was off runs once when `catchUp` says so), and `timeoutMs` bounds one run.
 *
 * A release's `verify` has no stand counterpart: `devkit-dev up` arms the timer, it runs nothing.
 */
export const DevStandScheduledRunSchema = SystemdScheduledRunSchema.omit({
  verify: true,
});

type ScheduledRoleIssue = { path: (string | number)[]; message: string };

/** Fields only a process that keeps running has, each with what a run does instead. */
const PROCESS_ONLY_FIELDS: ReadonlyArray<readonly [keyof DevStandRole, string]> = [
  [
    'readiness',
    'readiness: a run listens on nothing; systemd counts it done when it exits 0',
  ],
  ['handshake', 'a handshake: a run reports nothing before it ends'],
  ['restart', 'restart: a run that fails waits for the next instant of its schedule'],
  [
    'restartSec',
    'restartSec: a run that fails waits for the next instant of its schedule',
  ],
  [
    'restartBackoff',
    'restartBackoff: a run that fails waits for the next instant of its schedule',
  ],
];

/**
 * What a stand may not say about a scheduled role, by name: a process-only field, a pause (a
 * pause stops the service and its return starts it, which for a run is one run more, while the
 * timer would start it again in between), and a role that waits for it to start.
 */
export function scheduledDevStandRoleIssues(
  roles: readonly DevStandRole[],
): ScheduledRoleIssue[] {
  const issues: ScheduledRoleIssue[] = [];
  const scheduled = new Set(
    roles.filter((role) => role.schedule !== undefined).map((role) => role.id),
  );
  for (const [index, role] of roles.entries()) {
    if (role.schedule !== undefined) {
      for (const [field, why] of PROCESS_ONLY_FIELDS) {
        if (role[field] !== undefined)
          issues.push({
            path: ['roles', index, field],
            message: `role "${role.id}" is scheduled and declares ${why}`,
          });
      }
      if (role.memoryPause?.mode === 'pausable')
        issues.push({
          path: ['roles', index, 'memoryPause', 'mode'],
          message: `role "${role.id}" is scheduled and is pausable: a pause stops its service and the return starts it, which is one run more; declare memoryPause.mode 'keep'`,
        });
    }
    for (const [depIndex, { role: dependency }] of (role.dependsOn ?? []).entries()) {
      if (scheduled.has(dependency))
        issues.push({
          path: ['roles', index, 'dependsOn', depIndex],
          message: `role "${role.id}" depends on the scheduled role "${dependency}", which has no process to start before it`,
        });
    }
  }
  return issues;
}

/** The `[Service]` lines that make a role's service one run of its schedule. */
export function scheduledServiceDirectives(
  run: NonNullable<DevStandRole['schedule']>,
): string[] {
  /* A run is a process that ends: systemd counts the start done when it exits 0. */
  return ['Type=oneshot', `TimeoutStartSec=${run.timeoutMs}ms`];
}

/** The body of a scheduled role's timer, before the stand's ownership section. */
export function scheduledTimerLines(input: {
  standId: string;
  role: DevStandRole;
  run: NonNullable<DevStandRole['schedule']>;
  serviceUnit: string;
}): string[] {
  return [
    '[Unit]',
    `Description=${encodeScalar(`StitchDevKit DEV stand ${input.standId} (${input.role.id}) schedule`, 'Description')}`,
    '',
    '[Timer]',
    ...renderScheduleDirectives(input.run.schedule),
    `Unit=${input.serviceUnit}`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ];
}
