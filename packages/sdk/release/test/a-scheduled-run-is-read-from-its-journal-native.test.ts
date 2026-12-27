import { expect } from 'bun:test';
import { chmod } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  adoptProbeUnits,
  removeProbeUnits,
} from '../../../../test/fixtures/probe-units.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { SystemdScheduleBindingSchema } from '../src/contract/systemd-schedule.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { managedLogNamespace } from '../src/supervisor/systemd-boot-binding.ts';
import { createScheduledSystemdUnits } from '../src/supervisor/systemd-schedule-units.ts';
import { portableVariant } from './fixtures/portable-project.ts';
import { PROBE_ACCOUNT } from './fixtures/real-systemd-release.ts';

/*
 * A scheduled role's run writes into its application's journal namespace (`LogNamespace=`), and
 * the release records that namespace in the log source a reader is handed. Here the run happens
 * on the host's real systemd and journald, and the node's journal reader is asked twice: with the
 * recorded source it reads the run's own line, and without the namespace — what the source said
 * before — it does not, which is the case `apps logs` was in. Units carry `devkit-probe-`.
 */

const roots = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemctl'),
    needs.command('journalctl'),
  ),
);

nativeTest(
  "a scheduled run's output is read from the namespace its release recorded, and not without it",
  async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    /* Outside `/tmp`: the run's `/tmp` is its own (`PrivateTmp`). */
    const runtimeRoot = await roots.under('/run', 'devkit-probe-runtime-');
    await chmod(runtimeRoot, 0o755);
    const sha = 'c'.repeat(40);
    const roleUnit = `devkit-probe-role-${tag}.service`;
    const binding = SystemdScheduleBindingSchema.parse({
      unit: `devkit-probe-tick-${tag}.service`,
      launcher: '/bin/sh',
      entrypoint: 'tick.sh',
      user: PROBE_ACCOUNT.user,
      group: PROBE_ACCOUNT.group,
      memoryMb: 64,
      cpuPercent: 50,
      logNamespace: managedLogNamespace(roleUnit),
      run: { schedule: { calendar: '*-*-* 03:00:00' }, timeoutMs: 30_000 },
    });
    const releaseRoot = path.join(runtimeRoot, 'releases', sha);
    await mkdirExactMode(releaseRoot, { mode: 0o755, recursive: true });
    const line = `scheduled run ${tag} did its work`;
    await writeFileExactMode(path.join(releaseRoot, 'tick.sh'), `echo '${line}'\n`, {
      mode: 0o644,
    });
    /* Where the run's `ExecStartPre=` records its start, as a deployment lays it out. */
    await mkdirExactMode(path.join(runtimeRoot, 'state', 'runtime', 'systemd'), {
      mode: 0o755,
      recursive: true,
    });
    const units = createScheduledSystemdUnits({
      project: portableVariant({}, { runtimeRoot, environmentFile: '/dev/null' }),
      releaseSha: sha,
      name: 'tick',
      binding,
    });
    expect(units.log).toEqual({
      kind: 'journal',
      namespace: managedLogNamespace(roleUnit),
    });

    await adoptProbeUnits([binding.unit, roleUnit]);
    try {
      await writeFileExactMode(
        `/etc/systemd/system/${binding.unit}`,
        units.service.contents,
        { mode: 0o644 },
      );
      expect((await runProcess(['systemctl', 'daemon-reload'], '/')).exitCode).toBe(0);
      const started = await runProcess(['systemctl', 'start', '--', binding.unit], '/');
      /* The whole answer is shown when it fails; systemd may warn on stderr about a reload. */
      expect({ exitCode: started.exitCode, stderr: started.stderr }).toMatchObject({
        exitCode: 0,
      });

      const driver = createDefaultHostAppsDriver();
      const read = async (namespace: string | undefined) => {
        const slice = await driver.journal(binding.unit, 200, undefined, namespace);
        return slice.status === 'ok' ? slice.lines : [];
      };
      const recorded = units.log.kind === 'journal' ? units.log.namespace : undefined;
      await until(
        async () => (await read(recorded)).some((entry) => entry.includes(line)),
        30_000,
        "the recorded namespace holds the run's line",
      );
      /* The control: the host's journal has systemd's lines about the unit, and not the run's own. */
      const host = await read(undefined);
      expect(
        host.some((entry) => entry.includes(binding.unit) || entry.includes('tick')),
      ).toBe(true);
      expect(host.some((entry) => entry.includes(line))).toBe(false);
    } finally {
      await removeProbeUnits([binding.unit, roleUnit]);
    }
  },
  120_000,
);
