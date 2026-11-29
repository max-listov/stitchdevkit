import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { hasAuthenticatedPriorReleasePrefix } from '../src/runtime/generation-read.ts';
import { createRevisionBoundSystemdUnit } from '../src/supervisor/systemd-boot-binding.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const PRIOR_ENV_PREFIX = 'PRIOR_RELEASE';
const PRIOR_MANIFEST_KEY = 'prior-devkit';

async function createWireKitReleaseTree(input: {
  runtimeRoot: string;
  sha: string;
  manifestKey: string;
}) {
  const releaseRoot = path.join(input.runtimeRoot, 'releases', input.sha);
  const kitRoot = path.join(releaseRoot, 'node_modules', 'example-wire-kit');
  await mkdir(path.join(releaseRoot, 'dist'), { recursive: true });
  await mkdir(kitRoot, { recursive: true });
  await writeFile(path.join(releaseRoot, 'dist', 'index.js'), 'export {};\n');
  await writeFile(
    path.join(kitRoot, 'package.json'),
    `${JSON.stringify(
      {
        name: 'example-wire-kit',
        version: '1.0.0',
        bin: { 'example-wire': 'cli.js' },
        [input.manifestKey]: {
          wireService: {
            serviceSuffix: 'service',
            endpointPath: '/wire',
            socketEnvironment: 'EXAMPLE_WIRE_SOCKET',
            descriptor: {
              bin: 'example-wire',
              args: ['descriptor', '{projectId}', '--out', '{out}'],
            },
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  return releaseRoot;
}

describe('systemd rollback with prior wire-kit manifest key', () => {
  test('refuses prior manifest key by default and permits it when allowPriorManifestKey is true', async () => {
    const root = await tempRoot('systemd-prior-wire-');
    const runtimeRoot = path.join(root, 'srv');
    const sha = 'a'.repeat(40);
    await createWireKitReleaseTree({
      runtimeRoot,
      sha,
      manifestKey: PRIOR_MANIFEST_KEY,
    });
    const supervisor = createSystemdSupervisor({
      processes: {
        worker: {
          unit: 'example-worker.service',
          boot: {
            launcher: '/usr/bin/env',
            user: 'app',
            group: 'app',
            probe: { url: 'http://127.0.0.1:8080/health', timeoutMs: 2000 },
            wireServices: [{ kit: 'example-wire-kit', projectId: portableProject.id }],
          },
        },
      },
    });
    const project = defineReleaseProject({
      ...portableProject,
      runtimeRoot,
      observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
      runtimeErrorSignals: { combinedLog: ['FATAL'] },
      processSupervisor: supervisor,
      runtimeManifest: {
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            id: 'worker',
            kind: 'systemd',
            unit: 'example-worker.service',
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 128, cpuPercent: 50 },
          },
        ],
        routes: [],
      },
      processes: [
        {
          name: 'worker',
          cwd: '.',
          executable: 'dist/index.js',
          args: [],
          portEnv: [],
          outputs: ['dist'],
          runtimeStatePaths: [],
          stateRootEnv: [],
          logs: {
            out: 'logs/out.log',
            error: 'logs/err.log',
            combined: 'logs/combined.log',
          },
        },
      ],
    });
    const systemdBinding =
      project.processSupervisor.runtimeBindings?.kind === 'systemd'
        ? project.processSupervisor.runtimeBindings.processes.worker
        : undefined;
    if (!systemdBinding) throw new Error('expected systemd process binding');

    /* Negative control: a fresh release without allowPriorManifestKey still refuses. */
    expect(() =>
      createRevisionBoundSystemdUnit({
        project,
        releaseSha: sha,
        processName: 'worker',
        binding: systemdBinding,
      }),
    ).toThrow('wire-kit-manifest-absent');

    /* Positive control: authenticated rollback with allowPriorManifestKey renders the unit. */
    const unit = createRevisionBoundSystemdUnit({
      project,
      releaseSha: sha,
      processName: 'worker',
      binding: systemdBinding,
      allowPriorManifestKey: true,
    });
    expect(unit).not.toBeNull();
    expect(unit?.contents).toContain('EXAMPLE_WIRE_SOCKET=');
    expect(unit?.contents).toContain('example-service.service');
  });

  test('hasAuthenticatedPriorReleasePrefix requires matching retained .release.json proof', async () => {
    const root = await tempRoot('prior-prefix-auth-');
    const sha = 'b'.repeat(40);
    const releaseRoot = path.join(root, 'releases', sha);
    await mkdir(releaseRoot, { recursive: true });
    const legacyEnv = {
      [`${PRIOR_ENV_PREFIX}_SHA`]: sha,
      [`${PRIOR_ENV_PREFIX}_ROOT`]: releaseRoot,
      [`${PRIOR_ENV_PREFIX}_STATE_ROOT`]: path.join(root, 'state'),
    };
    const binding = { sha, releaseRoot, releaseEnvironment: legacyEnv };

    /* Negative control: no retained .release.json -> not authenticated. */
    expect(await hasAuthenticatedPriorReleasePrefix('worker', binding)).toBeFalse();

    /* Negative control: modern DEVKIT_RELEASE_* binding -> false. */
    expect(
      await hasAuthenticatedPriorReleasePrefix('worker', {
        sha,
        releaseRoot,
        releaseEnvironment: {
          DEVKIT_RELEASE_SHA: sha,
          DEVKIT_RELEASE_ROOT: releaseRoot,
          DEVKIT_RELEASE_STATE_ROOT: path.join(root, 'state'),
        },
      }),
    ).toBeFalse();

    /* Positive control: retained .release.json binds the same sha, root and prior prefix. */
    await writeFile(
      path.join(releaseRoot, '.release.json'),
      JSON.stringify({
        sha,
        processActivation: {
          bindings: {
            worker: {
              sha,
              releaseRoot,
              outputs: { dist: 'c'.repeat(64) },
              releaseEnvironment: legacyEnv,
            },
          },
        },
      }),
    );
    expect(await hasAuthenticatedPriorReleasePrefix('worker', binding)).toBeTrue();
  });
});
