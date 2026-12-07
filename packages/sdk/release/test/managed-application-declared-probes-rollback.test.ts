import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import type { ReleaseProcessSupervisor } from '../src/contract/adapters.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { createHttpProbe, createJsonProbe } from '../src/probes/http.ts';
import type { ReleaseProcessSnapshot } from '../src/process/process-binding.ts';
import { command } from './fixtures/route-logging-process.ts';
import { createReleaseFixture } from './project-fixture.ts';

const LOOPBACK_HOST = '127.0.0.1';

async function createTlsCertificate(directory: string, domains: readonly string[]) {
  const certificateFile = path.join(directory, 'certificate.pem');
  const keyFile = path.join(directory, 'key.pem');
  const primary = domains[0] ?? 'stage.example.invalid';
  const san = domains.map((domain) => `DNS:${domain}`).join(',');
  const issued = await command([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyFile,
    '-out',
    certificateFile,
    '-days',
    '2',
    '-subj',
    `/CN=${primary}`,
    '-addext',
    `subjectAltName=${san}`,
  ]);
  if (issued.exitCode !== 0) {
    throw new Error(`openssl certificate generation failed: ${issued.stderr}`);
  }
  return {
    certificateFile,
    certPem: await readFile(certificateFile, 'utf8'),
    keyPem: await readFile(keyFile, 'utf8'),
  };
}

function fixturePm2Supervisor(processName: string): ReleaseProcessSupervisor {
  let snapshot: ReleaseProcessSnapshot | null = null;
  return {
    id: 'pm2',
    capabilities: { targetBindingHandoff: false },
    async inspect(): Promise<Record<string, ReleaseProcessSnapshot>> {
      return snapshot ? { [processName]: snapshot } : {};
    },
    async plan(_context, input) {
      return {
        [processName]: input.selectedProcesses.includes(processName)
          ? { action: 'reconcile', reason: 'target-binding-change' }
          : { action: 'skip', reason: 'unselected' },
      };
    },
    async activate(_context, input) {
      const binding = input.bindings[processName];
      if (!binding) throw new Error(`Fixture process binding is missing: ${processName}`);
      snapshot = {
        pid: (snapshot?.pid ?? 40) + 1,
        restartCount: (snapshot?.restartCount ?? -1) + 1,
        startedAt: Date.now(),
        status: 'online',
        cwd: binding.releaseRoot,
        executable: path.join(binding.releaseRoot, 'build-output'),
        releaseSha: binding.sha,
        releaseRoot: binding.releaseRoot,
        definitionCanonical: true,
        releaseEnvironment: binding.releaseEnvironment,
        supervisorDefinitionSha256: binding.supervisorDefinitionSha256,
      };
      if (!input.sameRelease) await input.switchCurrent();
      return {
        actions: { [processName]: 'reconcile' },
        after: { [processName]: snapshot },
        observation: 'complete',
        operations: [],
        handoff: null,
      };
    },
    async assertHealthy() {},
  };
}

describe('managed application declared release probes rollback', () => {
  test('rolls back a candidate automatically when public /health.release differs from candidate SHA', async () => {
    const fixture = await createReleaseFixture({
      retainedReleases: 2,
      placement: {
        routes: { notApplicable: 'routes verified via declared public probes' },
      },
    });
    const tls = await createTlsCertificate(fixture.root, [
      'stage.example.invalid',
      'api.stage.example.invalid',
    ]);
    const firstSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    let servedPublicSha = firstSha;

    const loopbackServer = Bun.serve({
      hostname: LOOPBACK_HOST,
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    await writeFile(
      fixture.environmentFile,
      `FIXTURE=true\nFIXTURE_PORT=${loopbackServer.port}\n`,
      { mode: 0o600 },
    );
    const edgeServer = Bun.serve({
      hostname: LOOPBACK_HOST,
      port: 0,
      tls: { cert: tls.certPem, key: tls.keyPem },
      fetch(request) {
        const url = new URL(request.url);
        const host = request.headers.get('host');
        if (host === 'api.stage.example.invalid' && url.pathname === '/health') {
          return Response.json({ ok: true, release: servedPublicSha });
        }
        if (host === 'stage.example.invalid' && url.pathname === '/') {
          return new Response('<!doctype html><html><body>ok</body></html>', {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const edgeOrigin = `https://${LOOPBACK_HOST}:${edgeServer.port}`;
      const supervisor = fixturePm2Supervisor('example-app-stage-api');
      const release = defineManagedApplicationRelease({
        application: {
          schema: 'managed-application-release/v1',
          id: 'example-app',
          packageRoot: '.',
          entrypoint: 'build-output',
          inputs: ['scripts/**'],
          databaseInputs: ['migrations/**'],
          outputs: ['build-output', 'port-reader.js'],
          scripts: {
            check: 'check',
            test: 'test',
            lifecycle: 'test:lifecycle',
            build: 'build',
          },
          resourceBudget: { memoryMb: 256, cpuPercent: 50 },
          stateRootEnvironment: ['RUNTIME_DATA_ROOT'],
          shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
          routes: [],
          roles: [
            {
              id: 'api',
              entrypoint: 'build-output',
              portEnvironmentName: 'FIXTURE_PORT',
              readiness: {
                kind: 'http',
                url: `http://${LOOPBACK_HOST}:${loopbackServer.port}/health`,
                timeoutMs: 1_000,
              },
            },
          ],
          runtime: {
            mode: 'pm2',
            runtimeRoot: fixture.runtimeRoot,
            environmentFile: fixture.environmentFile,
          },
        },
        project: {
          ...fixture.project,
          probes: [
            createJsonProbe({
              id: 'public-api-health',
              phase: 'public',
              dependsOn: ['api-readiness'],
              url: `${edgeOrigin}/health`,
              requestHeaders: { Host: 'api.stage.example.invalid' },
              tls: {
                serverName: 'api.stage.example.invalid',
                certificateAuthorityFile: tls.certificateFile,
              },
              expectedStatus: 200,
              releasePath: 'release',
            }),
            createHttpProbe({
              id: 'public-site',
              phase: 'public',
              dependsOn: ['api-readiness'],
              url: `${edgeOrigin}/`,
              requestHeaders: { Host: 'stage.example.invalid' },
              tls: {
                serverName: 'stage.example.invalid',
                certificateAuthorityFile: tls.certificateFile,
              },
              redirect: 'manual',
              expectedStatus: 200,
            }),
          ],
        },
        observation: { deploymentId: 'primary', environment: 'stage' },
        pm2Supervisor: supervisor,
      });

      const component = release.componentGraph.components[0];
      if (!component) throw new Error('Managed application component missing');
      const plan = ComponentReleasePlanSchema.parse({
        schemaVersion: 5,
        kind: 'full',
        reason: 'declared public release probes proof',
        changedPaths: ['scripts/build.ts'],
        adoptionPaths: [],
        controlPlanePaths: [],
        components: [component.id],
        gates: component.gates,
        builds: component.builds,
        outputs: component.outputs,
        reusedOutputs: [],
        processes: component.processes,
        processOutputs: { [component.processes[0] ?? 'missing']: component.outputs },
        probes: release.componentGraph.universalProbes,
        databaseImpact: false,
      });

      const bootstrapOptions = ReleaseOptionsSchema.parse({
        ...fixture.options,
        command: 'bootstrap',
        sha: firstSha,
        project: release.project,
        plan,
        processMode: 'supervisor',
      });
      await runRelease(bootstrapOptions);
      const layout = createReleaseLayout(bootstrapOptions);
      expect(await getActiveReleaseSha(layout)).toBe(firstSha);
      const firstReport = JSON.parse(
        await readFile(
          path.join(layout.stateRoot, release.project.verificationReportFile),
          'utf8',
        ),
      );
      expect(firstReport.probes).toEqual({
        'api-readiness': 'passed',
        'public-api-health': 'passed',
        'public-site': 'passed',
      });

      await writeFile(path.join(fixture.publisherRoot, 'second.txt'), 'second\n');
      await git(fixture.publisherRoot, 'add', 'second.txt');
      await git(fixture.publisherRoot, 'commit', '-m', 'second release');
      await git(fixture.publisherRoot, 'push', 'origin', 'main');
      const secondSha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
      expect(secondSha).not.toBe(firstSha);

      /* Public /health continues serving firstSha while candidate is secondSha. */
      servedPublicSha = firstSha;
      const autoOptions = ReleaseOptionsSchema.parse({
        ...bootstrapOptions,
        command: 'auto',
        sha: secondSha,
      });
      await expect(runRelease(autoOptions)).rejects.toThrow(
        `public-api-health release mismatch: ${firstSha}`,
      );

      expect(await getActiveReleaseSha(layout)).toBe(firstSha);
      const snapshots = await supervisor.inspect({
        project: release.project,
        sha: firstSha,
        releaseRoot: layout.releaseRoot,
        currentLink: layout.currentLink,
        stateRoot: layout.stateRoot,
      });
      expect(snapshots['example-app-stage-api']?.releaseSha).toBe(firstSha);
      const attempt = JSON.parse(
        await readFile(
          path.join(layout.stateRoot, release.project.attemptReportFile),
          'utf8',
        ),
      );
      expect(attempt).toMatchObject({
        status: 'failed',
        currentSha: firstSha,
        failureKind: 'ReleaseProbePhaseFailure',
        failureDetail: `public-api-health release mismatch: ${firstSha}`,
        recovery: 'rolled-back',
      });
    } finally {
      loopbackServer.stop(true);
      edgeServer.stop(true);
    }
  }, 180_000);
});
