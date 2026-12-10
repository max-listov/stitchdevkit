import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createJsonProbe } from '../src/probes/http.ts';
import { resolveProbeTlsInit } from '../src/probes/http-response.ts';
import { ReleaseProbeFailure } from '../src/release/probe-failure.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';
import {
  baseApplication,
  createTlsCertificate,
} from './fixtures/managed-application-probe-world.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A probe declaration that cannot do what it says is refused when it is declared: a certificate
 * authority file that holds no certificate would otherwise leave the probe trusting the system
 * roots, and a probe bound to a process no role runs would be bound to no target at all.
 */

const tempRoot = temporaryRoots();
const LOOPBACK_HOST = '127.0.0.1';

describe('a declared probe that cannot do what it says is refused', () => {
  test('a declared certificate authority file without a certificate is configuration, not the system roots', async () => {
    const root = await tempRoot('probe-ca-');
    const tls = await createTlsCertificate(root, ['stage.example.invalid']);
    const unusable: ReadonlyArray<readonly [string, string]> = [
      ['empty-ca.pem', ''],
      ['blank-ca.pem', '\n  \n'],
      ['not-pem-ca.pem', 'not a certificate\n'],
    ];
    for (const [name, content] of unusable) {
      const file = path.join(root, name);
      await writeFile(file, content);
      const refused = await resolveProbeTlsInit({ certificateAuthorityFile: file }).catch(
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(ReleaseProbeFailure);
      expect(refused).toMatchObject({
        kind: 'configuration',
        message: `TLS certificate authority file holds no PEM certificate: ${file}`,
      });
    }
    expect(
      await resolveProbeTlsInit({ certificateAuthorityFile: tls.certificateFile }),
    ).toEqual({ tls: { ca: tls.certPem } });
  });

  test('refuses a probe bound to a process no role runs, and binds one that a role runs', async () => {
    const fixture = await createReleaseFixture();
    const declare = (process: string) =>
      boundManagedApplicationRelease({
        application: baseApplication(
          fixture.runtimeRoot,
          fixture.environmentFile,
          `http://${LOOPBACK_HOST}:3000/health`,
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
              process,
            }),
          ],
        },
        observation: { deploymentId: 'primary', environment: 'stage' },
      });
    expect(() => declare('example-app-stage-apl')).toThrow(
      'Probe public-api-health uses unknown process: example-app-stage-apl (the roles run example-app-stage-api)',
    );
    expect(
      declare('example-app-stage-api').project.runtimeManifest?.targets[0]?.probes,
    ).toEqual(['api-readiness', 'public-api-health']);
  });
});
