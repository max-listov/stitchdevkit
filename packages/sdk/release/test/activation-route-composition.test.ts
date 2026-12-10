import { expect, test } from 'bun:test';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  ProductionRuntimeManifestDeclarationSchema,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../src/engine/owned-release-paths.ts';
import { resolveActivationRouteComposition } from '../src/engine/stages/activation-route-composition.ts';
import type { ReleaseProcessBinding } from '../src/process/process-binding.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function fixture() {
  const base = await createReleaseFixture();
  const releaseProcess = base.project.processes[0];
  if (!releaseProcess) throw new Error('fixture process missing');
  const policy = {
    mode: 'production',
    dev: false,
    watch: false,
    hmr: false,
    build: false,
    typecheck: false,
  };
  const targets = ['api', 'web'].map((name) => ({
    kind: 'systemd',
    id: name,
    unit: `${name}.service`,
    lifecycle: 'continuous',
    criticality: 'critical',
    probes: [],
    resourceBudget: { memoryMb: 128, cpuPercent: 25 },
  }));
  const declaration = ProductionRuntimeManifestDeclarationSchema.parse({
    policy,
    targets,
    routes: ['api', 'web'].map((id) => ({ id, targetId: id })),
  });
  const project = boundReleaseProject({
    ...base.project,
    processSupervisor: {
      ...base.project.processSupervisor,
      runtimeBindings: {
        kind: 'systemd',
        processes: {
          api: { unit: 'api.service' },
          web: { unit: 'web.service' },
        },
      },
    },
    deployment: { deploymentId: 'primary', environment: 'production' },
    observation: { enabled: true, deploymentId: 'primary', environment: 'production' },
    processes: ['api', 'web'].map((name) => ({ ...releaseProcess, name })),
    runtimeManifest: declaration,
  });
  const options = { ...base.options, project, nodeIssuedPorts: { API_PORT: '4999' } };
  const layout = createReleaseLayout(options);
  const oldSha = '1'.repeat(40);
  const oldLayout = createReleaseLayout({ ...options, sha: oldSha });
  const manifest = (sha: string, apiPort: number, webPort: number) =>
    ProductionRuntimeManifestSchema.parse({
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'fixture',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha: sha,
      rollbackIdentity: null,
      policy,
      targets,
      routes: ['api', 'web'].map((id) => ({
        id,
        targetId: id,
        domains: [`${id}.example.invalid`],
        listeners: [{ port: 80, tls: false }],
        upstream: `http://127.0.0.1:${id === 'api' ? apiPort : webPort}`,
        ...(id === 'api' ? { upstreamPortEnvironmentName: 'API_PORT' } : {}),
      })),
    });
  const candidate = manifest(options.sha, 4100, 4101);
  const previous = manifest(oldSha, 3100, 3101);
  const candidateFile = path.join(layout.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  const previousFile = path.join(oldLayout.releaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  await Bun.write(candidateFile, JSON.stringify(candidate));
  await Bun.write(previousFile, JSON.stringify(previous));
  const bindings: Record<string, ReleaseProcessBinding> = {
    api: {
      sha: oldSha,
      releaseRoot: oldLayout.releaseRoot,
      outputs: { 'build-output': 'a'.repeat(64) },
      releaseEnvironment: { API_PORT: '3100' },
    },
    web: {
      sha: options.sha,
      releaseRoot: layout.releaseRoot,
      outputs: { 'build-output': 'b'.repeat(64) },
    },
  };
  return { options, layout, previous, previousFile, candidate, candidateFile, bindings };
}

test('a Web-only activation keeps the recorded API route and its issued port', async () => {
  const context = await fixture();
  const composed = await resolveActivationRouteComposition({
    ...context,
    selectedProcesses: ['web'],
  });
  expect(composed?.routes.find((one) => one.id === 'api')).toMatchObject({
    upstream: 'http://127.0.0.1:3100/',
  });
  expect(
    composed?.routes.find((one) => one.id === 'api')?.upstreamPortEnvironmentName,
  ).toBeUndefined();
  expect(composed?.routes.find((one) => one.id === 'web')?.upstream).toBe(
    'http://127.0.0.1:4101',
  );
  expect(await Bun.file(context.previousFile).text()).toBe(
    JSON.stringify(context.previous),
  );
  const full = await resolveActivationRouteComposition({
    ...context,
    selectedProcesses: ['api', 'web'],
  });
  expect(full?.routes.find((one) => one.id === 'api')?.upstream).toBe(
    'http://127.0.0.1:4100',
  );
});

test('removing a route from the candidate cannot erase a retained process route', async () => {
  const context = await fixture();
  await Bun.write(
    context.candidateFile,
    JSON.stringify({
      ...context.candidate,
      routes: context.candidate.routes.filter((route) => route.id === 'web'),
    }),
  );
  const composition = await resolveActivationRouteComposition({
    ...context,
    selectedProcesses: ['web'],
  });
  expect(composition?.routes.find((route) => route.id === 'api')?.upstream).toBe(
    'http://127.0.0.1:3100/',
  );
  await unlink(context.previousFile);
  await expect(
    resolveActivationRouteComposition({
      ...context,
      selectedProcesses: ['web'],
    }),
  ).rejects.toThrow('activation-retained-route-manifest-unavailable: api');
});

test('an unreadable retained route manifest or foreign binding fails before installation', async () => {
  const context = await fixture();
  await Bun.write(context.previousFile, '{invalid');
  await expect(
    resolveActivationRouteComposition({ ...context, selectedProcesses: ['web'] }),
  ).rejects.toThrow();
  await Bun.write(context.previousFile, JSON.stringify(context.previous));
  await Bun.write(
    context.previousFile,
    JSON.stringify({ ...context.previous, releaseSha: '2'.repeat(40) }),
  );
  await expect(
    resolveActivationRouteComposition({ ...context, selectedProcesses: ['web'] }),
  ).rejects.toThrow('activation-retained-route-sha-differs');
  await Bun.write(context.previousFile, JSON.stringify(context.previous));
  const api = context.bindings.api;
  if (!api) throw new Error('api missing');
  await expect(
    resolveActivationRouteComposition({
      ...context,
      bindings: {
        ...context.bindings,
        api: { ...api, releaseRoot: context.layout.releaseRoot },
      },
      selectedProcesses: ['web'],
    }),
  ).rejects.toThrow('activation-route-binding-root-differs');
  await expect(
    resolveActivationRouteComposition({
      ...context,
      bindings: {
        ...context.bindings,
        api: { ...api, releaseEnvironment: { API_PORT: '70000' } },
      },
      selectedProcesses: ['web'],
    }),
  ).rejects.toThrow('activation-retained-route-port-invalid');
});
