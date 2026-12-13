import path from 'node:path';
import { nodeUpdateExitCode } from './contract.ts';
import { NODE_UPDATE_INTERVAL_SECONDS } from './scheduler-policy.ts';

/**
 * What wakes up on a node to notice a release.
 *
 * A timer and not a daemon, deliberately. Nothing of ours lives between calls
 * on a node — the surface is a set of compiled binaries and a profile — and the
 * recorded architectural decision is that boot reconciliation stays a oneshot
 * over init rather than becoming a new application daemon. A timer keeps that
 * promise; a resident poller would quietly break it.
 *
 * The cadence is the part worth arguing about. Fifteen minutes between runs is
 * short enough that a fix published in the morning is on every node before
 * anybody notices it was published, and long enough that the check costs
 * nothing measurable. The randomized delay exists because a fleet of nodes that
 * all wake on the same second is a fleet that compiles the same surface on
 * every machine at once.
 */
interface NodeSurfaceUpdateUnits {
  service: string;
  timer: string;
}

/**
 * Above the longest apply the update's own deadline admits (with the largest transfer a source may
 * declare, an installer that starts as the deadline passes, the self-verification, wind-down and
 * tail after it) plus five minutes for the `ExecStartPost=` steps, so the update writes its own
 * verdict before systemd gives up on it. `node-update-operation-budget.test.ts` holds it above
 * the sum of the step bounds (`operation-budget.ts`); the unit cannot import them, because the
 * installer that renders it is imported by the steps.
 */
const START_TIMEOUT_SECONDS = 5_100;
/**
 * After a stop, the installer the updater already started keeps its bound, then the
 * self-verification, wind-down and tail: the same test holds it above their sum.
 */
const STOP_TIMEOUT_SECONDS = 1_140;

export function renderNodeSurfaceUpdateUnits(input: {
  binRoot: string;
  intervalSeconds?: number;
}): NodeSurfaceUpdateUnits {
  const interval = input.intervalSeconds ?? NODE_UPDATE_INTERVAL_SECONDS;
  const command = path.join(input.binRoot, 'node-surface-update');
  return {
    service: [
      '[Unit]',
      'Description=Update the StitchDevKit node surface from this machine authority',
      'After=local-fs.target network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=oneshot',
      `ExecStart=${command}`,
      /*
       * A held update (a dev build, an operator's hold) and one another update is already running
       * are states of the node, not failures of this run. Counted as failures, they left the unit
       * `failed` on every tick of a held node, red in every observer, and skipped the steps below,
       * so a held node never swept its idle stands.
       */
      `SuccessExitStatus=${nodeUpdateExitCode({ status: 'held' })} ${nodeUpdateExitCode({ status: 'busy' })}`,
      /* A rotation that failed is reported by its own output and never fails the update. */
      `ExecStartPost=-${path.join(input.binRoot, 'node-log-rotate')}`,
      /* Idle dev stands are evaluated after each timer tick; a refusal never fails the update. */
      `ExecStartPost=-${path.join(input.binRoot, 'node-dev-stand')} sweep`,
      /* Dead release attempts and canonical release transactions are reconciled after each tick. */
      `ExecStartPost=-${path.join(input.binRoot, 'node-abandoned-runs')}`,
      `TimeoutStartSec=${START_TIMEOUT_SECONDS}`,
      /*
       * A stop signals the updater alone, which asks a running installer to cancel and waits for
       * it: the installer finishes or rolls back its switch within its own bound, and only what is
       * left after the updater exited is killed. `control-group` would signal the installer itself
       * mid-switch, and the default 90 s stop timeout would kill it there.
       */
      'KillMode=mixed',
      `TimeoutStopSec=${STOP_TIMEOUT_SECONDS}`,
      'NoNewPrivileges=true',
      /*
       * No sandbox here on purpose: this unit installs system software, so the
       * paths it must write are the ones a sandbox exists to protect. What
       * bounds it is that it can only ever install what this machine's own
       * signed authority offers.
       */
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n'),
    timer: [
      '[Unit]',
      'Description=Check the StitchDevKit node surface against this machine authority',
      '',
      '[Timer]',
      'OnBootSec=10min',
      `OnUnitActiveSec=${interval}s`,
      'RandomizedDelaySec=300',
      'AccuracySec=60',
      /* A node that was off during a release catches up on the next boot. */
      'Persistent=true',
      'Unit=stitchdevkit-apps-update.service',
      '',
      '[Install]',
      'WantedBy=timers.target',
      '',
    ].join('\n'),
  };
}
