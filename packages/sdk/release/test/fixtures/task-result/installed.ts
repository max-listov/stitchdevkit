import assert from 'node:assert/strict';
import {
  ReleaseRequirementSchema,
  resolveReleaseRequirements,
} from 'stitchdevkit/quality/requirements';
import {
  observeTaskResultPublication,
  readTaskResultPublicationPage,
} from 'stitchdevkit/release/artifacts';
import { candidate, RESULT } from './owner.ts';

export async function installedTaskResultProof(root: string) {
  const built = await candidate(root);
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname === '/'
        ? new Response(null, { status: 302, headers: { location: '/archive' } })
        : new Response(built.bytes),
  });
  try {
    const input = {
      root,
      buildEventId: built.frozen.eventId,
      publicationEventId: built.published.eventId,
      registryObserver: {
        observe: async () => ({
          status: 'published',
          receipt: built.receipt,
          archiveUrl: `http://127.0.0.1:${server.port}/`,
        }),
      },
      now: () => new Date('2026-10-01T03:02:00.000Z'),
    };
    const observed = await observeTaskResultPublication(input);
    assert.equal(observed.status, 'verified');
    assert.equal((await observeTaskResultPublication(input)).cursor, observed.cursor);
    const requirement = ReleaseRequirementSchema.parse({
      task: 'example/library:2026-10-01-argument-limits.md',
      project: 'library',
      registry: 'npm',
      package: '@example/library',
      requires: 'task-result',
      result: RESULT,
    });
    const resolved = await resolveReleaseRequirements({
      requirements: [requirement],
      readPage: ({ cursor, limit }) =>
        readTaskResultPublicationPage({ root, cursor, limit }),
    });
    assert.equal(resolved.results[0]?.status, 'satisfied');
    const reopened = ReleaseRequirementSchema.parse({
      ...requirement,
      result: { ...RESULT, implementationId: crypto.randomUUID() },
    });
    assert.equal(
      (
        await resolveReleaseRequirements({
          requirements: [reopened],
          readPage: ({ cursor, limit }) =>
            readTaskResultPublicationPage({ root, cursor, limit }),
        })
      ).results[0]?.status,
      'waiting',
    );
    return {
      schema: 'task-result-installed-proof/v1',
      actualPackedBuildVerified: true,
      registryBytesVerified: true,
      executedGates: built.calls,
      repeatedDeliveryIdempotent: true,
      reopenedIterationRefused: true,
      resultSatisfiedWithoutFutureVersion: true,
    };
  } finally {
    await server.stop(true);
  }
}
