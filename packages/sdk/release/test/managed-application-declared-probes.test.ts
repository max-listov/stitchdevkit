import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { createHttpProbe, createJsonProbe } from '../src/probes/http.ts';
import { readProbeJson } from '../src/probes/http-response.ts';
import { createStaticSiteProbe } from '../src/probes/static-site.ts';
import { ReleaseProbeFailure } from '../src/release/probe-failure.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import {
  baseApplication,
  createTlsCertificate,
} from './fixtures/managed-application-probe-world.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const LOOPBACK_HOST = '127.0.0.1';

function errorCauseText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts = [error.message];
  let current: unknown = error.cause;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  if (current !== undefined) parts.push(String(current));
  return parts.join(' | ');
}

describe('managed application declared release probes', () => {
  test('merges declared public probes beside derived api-readiness in explain, targets and component plan', async () => {
    const fixture = await createReleaseFixture();
    const readinessUrl = `http://${LOOPBACK_HOST}:3000/health`;
    const release = boundManagedApplicationRelease({
      application: baseApplication(
        fixture.runtimeRoot,
        fixture.environmentFile,
        readinessUrl,
        { withStaticPart: true },
      ),
      project: {
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        probes: [
          createJsonProbe({
            id: 'public-api-health',
            phase: 'public',
            dependsOn: ['api-readiness'],
            url: 'https://api.stage.example.invalid/health',
            expectedStatus: 200,
            releasePath: 'release',
            process: 'example-app-stage-api',
          }),
          createStaticSiteProbe({
            id: 'public-site',
            phase: 'public',
            dependsOn: ['api-readiness'],
            targetId: 'web',
            domain: 'stage.example.invalid',
            tls: true,
            pages: ['/'],
          }),
        ],
      },
      observation: { deploymentId: 'primary', environment: 'stage' },
    });

    expect(release.project.probes.map((probe) => [probe.id, probe.phase])).toEqual([
      ['api-readiness', 'post-activation'],
      ['public-api-health', 'public'],
      ['public-site', 'public'],
    ]);
    expect(release.componentGraph.universalProbes).toEqual([
      'api-readiness',
      'public-api-health',
      'public-site',
    ]);
    expect(release.project.runtimeManifest?.targets[0]).toMatchObject({
      id: 'api',
      operator: { process: 'example-app-stage-api' },
      probes: ['api-readiness', 'public-api-health'],
    });

    const plan = planComponentRelease({
      graph: release.componentGraph,
      gateDefinitions: release.project.componentCommands?.gates ?? {},
      buildDefinitions: release.project.componentCommands?.builds,
      probeDefinitions: release.project.probes,
      changedPaths: ['scripts/build.ts'],
    });
    expect(plan.probes).toEqual(['api-readiness', 'public-api-health', 'public-site']);

    const explained = JSON.parse(explainReleaseProject(release.project));
    expect(
      explained.probes.map((probe: { id: string; phase: string; verify: string }) => ({
        id: probe.id,
        phase: probe.phase,
        verify: probe.verify,
      })),
    ).toEqual([
      { id: 'api-readiness', phase: 'post-activation', verify: '[function verify]' },
      { id: 'public-api-health', phase: 'public', verify: '[function verify]' },
      { id: 'public-site', phase: 'public', verify: '[function verify]' },
    ]);

    const deployConfig = defineReleaseDeployConfig({
      project: release.project,
      projectRoot: fixture.publisherRoot,
      artifactRoot: path.join(fixture.publisherRoot, '.release-artifact'),
      runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/build.ts'),
      componentGraph: release.componentGraph,
    });
    expect(deployConfig.project.probes.map((probe) => probe.id)).toEqual([
      'api-readiness',
      'public-api-health',
      'public-site',
    ]);
  });

  test('refuses duplicate probe ids, unknown dependencies, non-https tls options and non-http auto-exemption', async () => {
    const fixture = await createReleaseFixture();
    const readinessUrl = `http://${LOOPBACK_HOST}:3000/health`;
    expect(() =>
      boundManagedApplicationRelease({
        application: baseApplication(
          fixture.runtimeRoot,
          fixture.environmentFile,
          readinessUrl,
        ),
        project: {
          ...fixture.project,
          runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
          probes: [
            createHttpProbe({
              id: 'api-readiness',
              url: 'https://api.stage.example.invalid/health',
              expectedStatus: 200,
              phase: 'public',
            }),
          ],
        },
      }),
    ).toThrow('release probe id must be unique: api-readiness');

    expect(() =>
      boundManagedApplicationRelease({
        application: baseApplication(
          fixture.runtimeRoot,
          fixture.environmentFile,
          readinessUrl,
        ),
        project: {
          ...fixture.project,
          runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
          probes: [
            createHttpProbe({
              id: 'public-site',
              dependsOn: ['missing-probe'],
              url: 'https://stage.example.invalid/',
              expectedStatus: 200,
              phase: 'public',
            }),
          ],
        },
      }),
    ).toThrow('release probe dependency is unknown: public-site -> missing-probe');

    expect(() =>
      createHttpProbe({
        id: 'plain-http',
        url: 'http://stage.example.invalid/',
        tls: { serverName: 'stage.example.invalid' },
        expectedStatus: 200,
        phase: 'public',
      }),
    ).toThrow('tls options require an https:// URL');

    expect(() =>
      createJsonProbe({
        id: 'empty-tls',
        url: 'https://api.stage.example.invalid/health',
        tls: {},
        expectedStatus: 200,
        phase: 'public',
      }),
    ).toThrow('serverName, certificateAuthorityFile, or both');

    const nonHttpWithPublicProbe = boundManagedApplicationRelease({
      application: baseApplication(
        fixture.runtimeRoot,
        fixture.environmentFile,
        readinessUrl,
        { nonHttpRole: true },
      ),
      project: {
        ...fixture.project,
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
        probes: [
          createHttpProbe({
            id: 'public-site',
            url: 'https://stage.example.invalid/',
            expectedStatus: 200,
            phase: 'public',
          }),
        ],
      },
    });
    expect(
      nonHttpWithPublicProbe.project.availabilityMeasurementNotApplicable,
    ).toBeUndefined();
  });

  test('verifies TLS certificate hostname, status 200, redirect refusal and JSON releasePath over HTTPS', async () => {
    const root = await tempRoot('declared-probes-tls-');
    const tls = await createTlsCertificate(root, [
      'stage.example.invalid',
      'api.stage.example.invalid',
    ]);
    const candidateSha = 'a'.repeat(40);
    const wrongSha = 'b'.repeat(40);
    const server = Bun.serve({
      hostname: LOOPBACK_HOST,
      port: 0,
      tls: { cert: tls.certPem, key: tls.keyPem },
      fetch(request) {
        const url = new URL(request.url);
        const host = request.headers.get('host');
        if (host === 'api.stage.example.invalid' && url.pathname === '/health') {
          return Response.json({ ok: true, release: candidateSha });
        }
        if (host === 'api.stage.example.invalid' && url.pathname === '/wrong-sha') {
          return Response.json({ ok: true, release: wrongSha });
        }
        if (host === 'stage.example.invalid' && url.pathname === '/') {
          return new Response('<!doctype html><html><body>ready</body></html>', {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
        if (host === 'stage.example.invalid' && url.pathname === '/redirect') {
          return new Response(null, { status: 302, headers: { location: '/' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    try {
      const origin = `https://${LOOPBACK_HOST}:${server.port}`;
      const context = {
        activation: null,
        project: (await createReleaseFixture()).project,
        sha: candidateSha,
        releaseRoot: root,
        stateRoot: root,
        environment: {},
        processBindings: {},
      };

      const apiProbe = createJsonProbe({
        id: 'public-api-health',
        url: `${origin}/health`,
        requestHeaders: { Host: 'api.stage.example.invalid' },
        tls: {
          serverName: 'api.stage.example.invalid',
          certificateAuthorityFile: tls.certificateFile,
        },
        expectedStatus: 200,
        releasePath: 'release',
        phase: 'public',
      });
      await expect(apiProbe.verify(context)).resolves.toEqual({ responseStatus: 200 });

      const siteProbe = createHttpProbe({
        id: 'public-site',
        url: `${origin}/`,
        requestHeaders: { Host: 'stage.example.invalid' },
        tls: {
          serverName: 'stage.example.invalid',
          certificateAuthorityFile: tls.certificateFile,
        },
        redirect: 'manual',
        expectedStatus: 200,
        phase: 'public',
      });
      await expect(siteProbe.verify(context)).resolves.toBeUndefined();

      expect(
        await readProbeJson({
          id: 'public-api-direct',
          url: `${origin}/health`,
          requestHeaders: { Host: 'api.stage.example.invalid' },
          tls: {
            serverName: 'api.stage.example.invalid',
            certificateAuthorityFile: tls.certificateFile,
          },
          expectedStatus: 200,
        }),
      ).toEqual({ json: { ok: true, release: candidateSha }, responseStatus: 200 });

      const wrongDomainError = await createHttpProbe({
        id: 'public-site-wrong-domain',
        url: `${origin}/`,
        tls: {
          serverName: 'other.example.invalid',
          certificateAuthorityFile: tls.certificateFile,
        },
        expectedStatus: 200,
        phase: 'public',
      })
        .verify(context)
        .catch((error: unknown) => error);
      expect(wrongDomainError).toBeInstanceOf(ReleaseProbeFailure);
      expect(errorCauseText(wrongDomainError)).toContain('ERR_TLS_CERT_ALTNAME_INVALID');

      await expect(
        createJsonProbe({
          id: 'public-api-untrusted',
          url: `${origin}/health`,
          tls: { serverName: 'api.stage.example.invalid' },
          expectedStatus: 200,
          phase: 'public',
        }).verify(context),
      ).rejects.toBeInstanceOf(ReleaseProbeFailure);

      const missingCaError = await createHttpProbe({
        id: 'public-site-missing-ca',
        url: `${origin}/`,
        tls: {
          serverName: 'stage.example.invalid',
          certificateAuthorityFile: path.join(root, 'missing-ca.pem'),
        },
        expectedStatus: 200,
        phase: 'public',
      })
        .verify(context)
        .catch((error: unknown) => error);
      expect(missingCaError).toMatchObject({
        kind: 'configuration',
        message: expect.stringContaining('missing-ca.pem'),
      });

      await expect(
        createHttpProbe({
          id: 'public-site-redirect',
          url: `${origin}/redirect`,
          requestHeaders: { Host: 'stage.example.invalid' },
          tls: {
            serverName: 'stage.example.invalid',
            certificateAuthorityFile: tls.certificateFile,
          },
          redirect: 'manual',
          expectedStatus: 200,
          phase: 'public',
        }).verify(context),
      ).rejects.toThrow('public-site-redirect returned 302, expected 200');

      await expect(
        createJsonProbe({
          id: 'public-api-mismatch',
          url: `${origin}/wrong-sha`,
          requestHeaders: { Host: 'api.stage.example.invalid' },
          tls: {
            serverName: 'api.stage.example.invalid',
            certificateAuthorityFile: tls.certificateFile,
          },
          expectedStatus: 200,
          releasePath: 'release',
          phase: 'public',
        }).verify(context),
      ).rejects.toThrow(`public-api-mismatch release mismatch: ${wrongSha}`);
    } finally {
      server.stop(true);
    }
  });
});
