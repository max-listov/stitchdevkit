import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import {
  type ReleaseMemory,
  type ReleaseMemorySystemdProbe,
  releaseMemoryListDrift,
} from '../src/node/policy/release-memory-contract.ts';
import { runNodeSettingsCli } from '../src/node/settings/cli.ts';
import { readNodeSettings } from '../src/node/settings/node-settings.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const tempRoot = temporaryRoots();

describe('the lists of stands, their drift and CLI reporting', () => {
  test('judges systemd units and slice drift, refuses unjudged when unreadable', async () => {
    const systemdOnly: ReleaseMemory = {
      pauseSystemd: [{ unit: 'dev-web.service', reason: 'holds 3 GiB' }],
      keepSystemd: [{ unit: 'dev-agent.service', reason: 'kept online' }],
      systemdSlice: 'dev-stands.slice',
    };
    const loadedProbe: ReleaseMemorySystemdProbe = {
      inspectUnits: async (units) =>
        new Map(
          units.map((unit) => [
            unit,
            { loadState: 'loaded', activeState: 'active', subState: 'running' },
          ]),
        ),
      sliceServices: async () => ['dev-web.service', 'dev-agent.service'],
    };
    expect(await releaseMemoryListDrift(systemdOnly, loadedProbe)).toBeNull();

    const driftProbe: ReleaseMemorySystemdProbe = {
      inspectUnits: async () =>
        new Map([
          [
            'dev-web.service',
            { loadState: 'loaded', activeState: 'active', subState: 'running' },
          ],
          [
            'dev-agent.service',
            { loadState: 'not-found', activeState: 'inactive', subState: 'dead' },
          ],
        ]),
      sliceServices: async () => ['dev-web.service', 'dev-extra.service'],
    };
    const drift = await releaseMemoryListDrift(systemdOnly, driftProbe);
    expect(drift?.absent).toEqual(['dev-agent.service']);
    expect(drift?.unlisted).toEqual(['dev-extra.service']);
    expect(drift?.said).toContain('systemd does not have loaded');
    expect(drift?.said).toContain(
      'systemd slice dev-stands.slice holds dev-extra.service',
    );

    /* What the command asks systemd before it writes the lists. */
    const targetRoot = await tempRoot('settings-systemd-');
    const list = async (systemd: ReleaseMemorySystemdProbe, unit: string) => {
      const said: string[] = [];
      const exitCode = await runNodeSettingsCli({
        args: ['pause-stands', unit, 'holds 3 GiB', '--why', 'the test'],
        targetRoot,
        platform: 'linux',
        systemd,
        stdout: (text) => said.push(text),
        stderr: (text) => said.push(text),
      });
      return { exitCode, said: said.join('') };
    };
    expect((await list(loadedProbe, 'dev-web.service')).exitCode).toBe(0);
    const unknown = await list(driftProbe, 'dev-agent.service');
    expect(unknown.exitCode).toBe(1);
    expect(unknown.said).toContain('dev-agent.service');
    const unread = await list(
      { inspectUnits: async () => null, sliceServices: async () => null },
      'dev-other.service',
    );
    expect(unread.exitCode).toBe(1);
    expect(unread.said).toContain('systemd');
    expect(
      readNodeSettings(
        path.join(targetRoot, 'etc/stitchdevkit'),
        (settings) => settings['pause-stands'],
      ),
    ).toEqual({ 'dev-web.service': 'holds 3 GiB' });
  });

  test('readNodeMemoryPauses and devkit stand-pauses surface configured systemd stands cleanly', async () => {
    const targetRoot = await tempRoot('stand-pauses-systemd-cli-');
    const policyDir = path.join(targetRoot, 'etc/stitchdevkit');
    const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    await mkdir(policyDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      path.join(policyDir, 'profile.json'),
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'test',
        stateRoot,
      }),
    );
    await writeNodeSettings(policyDir, {
      'queue-folder': stateRoot,
      places: 1,
      'run-budget': { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 },
    });
    await writeNodeSettings(policyDir, {
      'pause-stands': { 'dev-web.service': 'dev web holds 3 GiB' },
    });

    const snapshot = await readNodeMemoryPauses({
      profileFile: path.join(policyDir, 'profile.json'),
    });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.configuredStands).toEqual([
        { name: 'dev-web.service', reason: 'dev web holds 3 GiB' },
      ]);
    }

    const cliOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => cliOut.push(text),
        stderr: () => {},
        location: { targetRoot },
      }),
    ).toBe(0);
    expect(cliOut.join('')).toContain('Configured pausable stands: dev-web.service.');

    const standOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', 'dev-web.service'],
        stdout: (text) => standOut.push(text),
        stderr: () => {},
        location: { targetRoot },
      }),
    ).toBe(0);
    expect(standOut.join('')).toContain('in pause-stands: dev web holds 3 GiB');
  });
});
