import { expect, test } from 'bun:test';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { declareInternalReleaseJob } from '../src/node/job/internal-release-job.ts';
import {
  NodeJobCatalogSchema,
  NodeJobSchema,
  NodeJobStartOutcomeSchema,
} from '../src/node/job/node-job-contract.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { createInstalledRuntimeOwner } from '../src/runtime/owner/installed-owner.ts';
import {
  RUNTIME_OWNER_REVISION,
  RUNTIME_OWNER_SERVICE,
} from '../src/runtime/owner/owner-policy.ts';

const tempRoot = temporaryRoots();

test('the actual job ingress fences caller and selector before starting internal publication', async () => {
  const root = await tempRoot('internal-job-ingress-');
  let executions = 0;
  const job = declareInternalReleaseJob({
    name: 'publish-suite',
    command: '/bin/echo',
    profileRevision: 'a'.repeat(64),
    limits: { timeoutMs: 1000, reserveMemoryMb: 16, resourceClass: 'light' },
  });
  const node = await createInstalledRuntimeOwner({
    profile: HostAppsProfileSchema.parse({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'node-alpha',
      environment: 'production',
      stateRoot: root,
      jobs: [job],
    }),
    bootId: async () => 'boot-one',
  });
  const service = await startResidentNodeReadService({
    socketPath: path.join(root, 'read.sock'),
    runtimeOwner: node,
    runtimeAccess: Object.assign(
      ({
        caller,
        scope,
        target,
      }: {
        caller: string;
        scope: string;
        target: string | null;
      }) => {
        if (
          caller !== 'release-ui' ||
          (scope === 'runtime-job' && target !== 'publish-suite')
        )
          throw new Error('denied');
        if (scope === 'runtime-job') executions += 1;
      },
      /* The one caller runs jobs and holds no `dev-stand-pin`. */
      { grantedTargets: () => [] },
    ),
    handlers: {
      snapshot: async () => ({}),
      failures: async () => ({}),
      targets: async () => ({}),
      observations: async () => ({}),
      plane: async () => ({}),
      ports: async () => ({}),
      routes: async () => ({}),
      databases: async () => ({}),
      publications: async () => ({}),
      receipt: async () => ({}),
      log: async () => ({}),
    },
  });
  const post = (caller: string, operation: string, payload: unknown) =>
    fetch('http://example.invalid/v1/runtime-owner', {
      unix: service.runtimeOwnerSocketPath,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1,
        id: crypto.randomUUID(),
        caller,
        service: RUNTIME_OWNER_SERVICE,
        revision: RUNTIME_OWNER_REVISION,
        operation,
        payload: JSON.stringify(payload),
      }),
    });
  try {
    const catalog = await post('release-ui', 'jobs', { requestId: crypto.randomUUID() });
    expect(catalog.status).toBe(200);
    const body = NodeJobCatalogSchema.parse(await catalog.json());
    expect(body.jobs[0]?.parameters[1]?.values).toEqual(['a'.repeat(64)]);
    expect(JSON.stringify(body)).not.toContain('/bin/echo');
    const input = {
      requestId: crypto.randomUUID(),
      name: 'publish-suite',
      arguments: { action: 'start', 'profile-revision': 'b'.repeat(64) },
    };
    const stale = await post('release-ui', 'job-start', input);
    expect(stale.status).toBe(200);
    expect(NodeJobStartOutcomeSchema.parse(await stale.json()).status).toBe(
      'invalid-arguments',
    );
    const foreign = await post('another-ui', 'job-start', input);
    expect(foreign.status).toBe(403);
    const other = await post('release-ui', 'job-start', {
      ...input,
      name: 'another-suite',
    });
    expect(other.status).toBe(403);
    expect(executions).toBe(1);
    const valid = {
      ...input,
      arguments: { action: 'start', 'profile-revision': 'a'.repeat(64) },
    };
    const accepted = NodeJobStartOutcomeSchema.parse(
      await (await post('release-ui', 'job-start', valid)).json(),
    );
    expect(accepted.status).toBe('accepted');
    if (accepted.status !== 'accepted') throw new Error('not accepted');
    expect(
      NodeJobStartOutcomeSchema.parse(
        await (await post('release-ui', 'job-start', valid)).json(),
      ).status,
    ).toBe('already-accepted');
    expect(
      NodeJobStartOutcomeSchema.parse(
        await (
          await post('release-ui', 'job-start', {
            ...valid,
            arguments: { ...valid.arguments, action: 'resume' },
          })
        ).json(),
      ).status,
    ).toBe('idempotency-conflict');
    const status = await untilRead(
      async () => {
        const reply = await post('release-ui', 'job-status', {
          requestId: crypto.randomUUID(),
          jobId: accepted.job.jobId,
        });
        return NodeJobSchema.parse(await reply.json());
      },
      (job) => job.status === 'succeeded',
      5_000,
      'the accepted job succeeded',
    );
    expect(status.status).toBe('succeeded');
  } finally {
    await service.close();
  }
});
