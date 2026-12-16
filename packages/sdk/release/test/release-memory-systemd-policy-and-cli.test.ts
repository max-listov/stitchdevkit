import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { runNodePolicy } from '../src/node/policy/policy.ts';
import {
  type ReleaseMemory,
  type ReleaseMemorySystemdProbe,
  releaseMemoryListDrift,
} from '../src/node/policy/release-memory-contract.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';

const tempRoot = temporaryRoots();

describe('release-memory/v1 systemd stand policy drift and CLI reporting', () => {
  test('judges systemd units and slice drift, refuses unjudged when unreadable, and refuses removed keys', async () => {
    const systemdOnly: ReleaseMemory = {
      schema: 'release-memory/v1',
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

    const root = await tempRoot('node-policy-systemd-');
    const sourceDir = path.join(root, 'src');
    const etcDir = path.join(root, 'etc');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(etcDir, { recursive: true });
    await writeFile(
      path.join(sourceDir, 'release-memory.json'),
      `${JSON.stringify(systemdOnly, null, 2)}\n`,
    );
    const sound = await runNodePolicy(
      {
        mode: 'check',
        source: { kind: 'directory', directory: sourceDir },
        to: etcDir,
        layout: path.join(root, 'absent-layout.json'),
        historyDir: null,
      },
      { systemd: loadedProbe },
    );
    expect(sound.exitCode).toBe(0);
    expect(sound.lines[0]).toContain(
      'names every systemd stand: 1 paused by a release, 1 kept running in dev-stands.slice',
    );

    const unjudged = await runNodePolicy(
      {
        mode: 'check',
        source: { kind: 'directory', directory: sourceDir },
        to: etcDir,
        layout: path.join(root, 'absent-layout.json'),
        historyDir: null,
      },
      {
        systemd: { inspectUnits: async () => null, sliceServices: async () => null },
      },
    );
    expect(unjudged.exitCode).toBe(1);
    expect(unjudged.lines[0]).toStartWith(
      'release-memory.json: release-memory-unjudged:',
    );

    /* Legacy pauseLegacy key is refused by name. */
    await writeFile(
      path.join(sourceDir, 'release-memory.json'),
      `${JSON.stringify({
        schema: 'release-memory/v1',
        pauseLegacy: [{ name: 'stand-a', reason: 'removed supervisor' }],
      })}\n`,
    );
    const refusedLegacy = await runNodePolicy(
      {
        mode: 'check',
        source: { kind: 'directory', directory: sourceDir },
        to: etcDir,
        layout: path.join(root, 'absent-layout.json'),
        historyDir: null,
      },
      { systemd: loadedProbe },
    );
    expect(refusedLegacy.exitCode).toBe(1);
    expect(refusedLegacy.lines[0]).toContain('pauseLegacy');
  });

  test('readNodeMemoryPauses and devkit stand-pauses surface configured systemd stands cleanly', async () => {
    const targetRoot = await tempRoot('stand-pauses-systemd-cli-');
    const policyDir = path.join(targetRoot, 'etc/stitchdevkit');
    const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
    await mkdir(policyDir, { recursive: true });
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      path.join(policyDir, 'apps-profile.json'),
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-node',
        environment: 'test',
        stateRoot,
      }),
    );
    await writeFile(
      path.join(policyDir, 'run-envelope.json'),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: {
          admissionRoot: stateRoot,
          concurrentRuns: 1,
          budget: { memoryMb: 8_192, cpuPercent: 100, scratchMb: 1_024 },
        },
      }),
    );
    await writeFile(
      path.join(policyDir, 'release-memory.json'),
      JSON.stringify({
        schema: 'release-memory/v1',
        pauseSystemd: [{ unit: 'dev-web.service', reason: 'dev web holds 3 GiB' }],
      }),
    );

    const snapshot = await readNodeMemoryPauses({
      profileFile: path.join(policyDir, 'apps-profile.json'),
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
    expect(standOut.join('')).toContain(
      'configured in release-memory.json: dev web holds 3 GiB',
    );
  });
});
