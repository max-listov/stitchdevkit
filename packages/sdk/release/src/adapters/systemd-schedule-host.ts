import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isMissing } from '../../../src/fs-presence.ts';
import { refuseHostUnitHidingItsPaths } from '../supervisor/unit-hidden-paths.ts';
import { hostCapture, hostRun, type SystemdHostRuntime } from './systemd-host-runtime.ts';
import { readUnitFile } from './systemd-host-unit-files.ts';
import type { SystemdScheduleHost } from './systemd-schedules.ts';
import { type SystemctlCalls, startSystemdUnit } from './systemd-unit-start.ts';

/** The schedules' host operations on a real systemd: unit files under its root and `systemctl`. */
export function createSystemdScheduleHost(
  runtime: SystemdHostRuntime,
): SystemdScheduleHost {
  const destination = (unit: string) => path.join(runtime.systemdRoot, 'system', unit);
  const systemctl: SystemctlCalls = {
    async query(args) {
      const result = await runtime.capture(hostCapture('systemctl', [...args]));
      if (result.exitCode !== 0)
        throw new Error(`systemctl ${args.join(' ')} exited ${result.exitCode}`);
      return result.stdout;
    },
    run: (args) => runtime.run(hostRun('systemctl', [...args])),
  };
  return {
    readUnit: (unit) => readUnitFile(destination(unit)),
    async writeUnit(unit, contents) {
      if (contents !== null) {
        refuseHostUnitHidingItsPaths(destination(unit), contents);
        await writeFileAtomic(destination(unit), contents, { mode: 0o644 });
        return;
      }
      await unlink(destination(unit)).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
    },
    reload: () => systemctl.run(['daemon-reload']),
    async unitState(unit) {
      /* `is-enabled` and `is-active` answer through their exit code; their output is the word. */
      const enabled = await runtime.capture(
        hostCapture('systemctl', ['is-enabled', '--', unit]),
      );
      const active = await runtime.capture(
        hostCapture('systemctl', ['is-active', '--', unit]),
      );
      return {
        enabled: enabled.stdout.trim() === 'enabled',
        active: active.stdout.trim() === 'active',
      };
    },
    systemctl: (args) => systemctl.run(args),
    /* A `oneshot` start returns when the run ends; a failed run fails the start in systemd's words. */
    runOnce: (unit) => startSystemdUnit(unit, systemctl),
  };
}
