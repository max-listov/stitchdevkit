import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { BoundManagedApplicationReleaseInput } from './bound-release-project.ts';
import { command } from './route-logging-process.ts';

/** A managed application to declare probes against, and a certificate a probe trusts. */

export async function createTlsCertificate(
  directory: string,
  domains: readonly string[],
) {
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

export function baseApplication(
  runtimeRoot: string,
  environmentFile: string,
  readinessUrl: string,
  options?: { withStaticPart?: boolean; nonHttpRole?: boolean },
): BoundManagedApplicationReleaseInput['application'] {
  return {
    schema: 'managed-application-release/v1',
    id: 'example-app',
    packageRoot: '.',
    entrypoint: 'build-output',
    inputs: ['scripts/**'],
    databaseInputs: ['migrations/**'],
    outputs: ['build-output'],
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
        ...(options?.nonHttpRole
          ? { readiness: { kind: 'application-state', timeoutMs: 1_000 } }
          : {
              portEnvironmentName: 'API_PORT',
              readiness: { kind: 'http', url: readinessUrl, timeoutMs: 1_000 },
            }),
      },
    ],
    ...(options?.withStaticPart
      ? {
          parts: [
            {
              id: 'web',
              inputs: ['web/**'],
              dependencies: [],
              outputs: ['web-dist'],
              scripts: { build: 'build:web' },
              serving: {
                root: 'web-dist',
                cleanUrls: true,
                immutablePrefixes: ['/assets/'],
                notFoundPage: '404.html',
              },
            },
          ],
        }
      : {}),
    runtime: {
      runtimeRoot,
      environmentFile,
      launcher: process.execPath,
      user: 'app',
      group: 'app',
    },
  };
}
