import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from 'stitchdevkit';
import {
  ReleaseRequirementSchema,
  resolveReleaseRequirements,
} from 'stitchdevkit/quality/requirements';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import { roots } from '../src/node/observation/observation-journal-layout.ts';
import { appendPublicationEvent } from '../src/publication/observation.ts';
import {
  appendTaskResultPublicationEvidence,
  readTaskResultPublicationPage,
} from '../src/task-result/task-result-journal.ts';
import { observeTaskResultPublication } from '../src/task-result/task-result-observer.ts';
import { readTaskResultPackageFile } from '../src/task-result/task-result-package.ts';
import {
  verifyPublishedTaskResults,
  verifyTaskResultPublicationProof,
} from '../src/task-result/task-result-publication.ts';
import { candidate, RESULT } from './fixtures/task-result/owner.ts';

const tempRoot = temporaryRoots();

const requirement = (
  packageName = '@example/library',
  implementationId = RESULT.implementationId,
) =>
  ReleaseRequirementSchema.parse({
    task: 'example/library:2026-10-01-argument-limits.md',
    project: 'library',
    registry: 'npm',
    package: packageName,
    requires: 'task-result',
    result: { ...RESULT, implementationId },
    after: '1.0.0',
  });
async function fixture(action: (root: string) => Promise<void>) {
  const root = await tempRoot('task-result-publication-');
  await action(root);
}
const clock = () => new Date('2026-10-01T03:02:00.000Z');

test('native packed result, gates, actual registry bytes, durable journal and portable multi-package resolution', async () =>
  fixture(async (root) => {
    const built = await candidate(root);
    const second = await candidate(root, '@example/second');
    const server = Bun.serve({
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === '/redirect'
          ? new Response(null, { status: 302, headers: { location: '/' } })
          : new Response(
              new URL(request.url).pathname === '/second' ? second.bytes : built.bytes,
            ),
    });
    try {
      expect(built.calls).toBe(1);
      const observer = {
        observe: async ({ package: name }: { package: string }) => ({
          status: 'published',
          receipt: name === '@example/second' ? second.receipt : built.receipt,
          archiveUrl: `http://127.0.0.1:${server.port}${name === '@example/second' ? '/second' : '/'}`,
        }),
      };
      const proof = await observeTaskResultPublication({
        root,
        buildEventId: built.frozen.eventId,
        publicationEventId: built.published.eventId,
        registryObserver: observer,
        now: clock,
      });
      expect(proof.status).toBe('verified');
      if (proof.status !== 'verified') throw new Error('expected publication proof');
      const [publishedProof] = proof.proofs;
      if (!publishedProof) throw new Error('expected frozen proof');
      if (publishedProof.registryReceipt.schema !== 'task-result-registry-receipt/v1')
        throw new Error('expected HTTP registry proof');
      const { digest: _digest, ...binding } = publishedProof;
      const changedBinding = {
        ...binding,
        registryReceipt: {
          ...publishedProof.registryReceipt,
          url: 'https://registry.invalid/changed-artifact',
        },
      };
      await expect(
        appendTaskResultPublicationEvidence({
          root,
          publicationEventId: built.published.eventId,
          proofs: [
            verifyTaskResultPublicationProof({
              ...changedBinding,
              digest: canonicalDigest(changedBinding),
            }),
          ],
        }),
      ).rejects.toThrow('task-result-publication-retained-proof-mismatch');
      const corrupted = {
        ...publishedProof,
        build: {
          ...publishedProof.build,
          includedFiles: [{ path: 'feature.ts', digest: '0'.repeat(64) }],
        },
      };
      expect(() => verifyTaskResultPublicationProof(corrupted)).toThrow(
        'task-result-build-proof-invalid',
      );
      const corruptResolution = await resolveReleaseRequirements({
        requirements: [requirement()],
        readPage: async () => ({
          schema: 'task-result-publications/v1',
          status: 'ok',
          publications: [
            {
              project: publishedProof.build.project,
              registry: publishedProof.build.registry,
              package: publishedProof.build.package,
              version: publishedProof.build.version,
              sourceSha: publishedProof.build.sourceSha,
              taskResults: [corrupted],
            },
          ],
          complete: true,
          historyComplete: true,
          nextCursor: null,
        }),
      });
      expect(corruptResolution.results[0]).toMatchObject({
        status: 'unavailable',
        reason: 'incomplete-link',
      });
      expect(
        await observeTaskResultPublication({
          root,
          buildEventId: built.frozen.eventId,
          publicationEventId: built.published.eventId,
          registryObserver: observer,
          now: () => new Date('2026-10-01T03:03:00.000Z'),
        }),
      ).toEqual(proof);
      let result = await resolveReleaseRequirements({
        requirements: [requirement(), requirement('@example/second')],
        readPage: ({ cursor, limit }) =>
          readTaskResultPublicationPage({ root, cursor, limit }),
      });
      expect(result.results.map((entry) => entry.status)).toEqual([
        'satisfied',
        'waiting',
      ]);
      await observeTaskResultPublication({
        root,
        buildEventId: second.frozen.eventId,
        publicationEventId: second.published.eventId,
        registryObserver: observer,
        now: clock,
      });
      result = await resolveReleaseRequirements({
        requirements: [requirement(), requirement('@example/second')],
        readPage: ({ cursor, limit }) =>
          readTaskResultPublicationPage({ root, cursor, limit }),
      });
      expect(result.results.map((entry) => entry.status)).toEqual([
        'satisfied',
        'satisfied',
      ]);
      expect((await readObservationJournal({ runtimeRoot: root })).status).toBe('ok');
      // Restart is represented by fresh function calls reading only the persistent journal.
      expect(
        (
          await resolveReleaseRequirements({
            requirements: [requirement()],
            readPage: ({ cursor }) =>
              readTaskResultPublicationPage({ root, cursor, limit: 1 }),
            maxPages: 100,
          })
        ).results[0]?.status,
      ).toBe('satisfied');
      expect(
        (
          await resolveReleaseRequirements({
            requirements: [requirement('@example/library', crypto.randomUUID())],
            readPage: ({ cursor, limit }) =>
              readTaskResultPublicationPage({ root, cursor, limit }),
          })
        ).results[0],
      ).toMatchObject({ status: 'waiting', reason: 'implementation-mismatch' });
      expect(
        (await readTaskResultPublicationPage({ root: path.join(root, 'missing') }))
          .status,
      ).toBe('unavailable');
    } finally {
      await server.stop(true);
    }
  }));

test('newer verified release and done-like metadata do not manufacture a task-result mapping', async () =>
  fixture(async (root) => {
    const built = await candidate(root);
    await appendPublicationEvent({
      root,
      run: {
        ...built.run,
        invocationId: crypto.randomUUID(),
        version: '3.0.0',
        evidence: { ci: null, release: null },
      },
      transition: {
        stage: 'publish',
        state: 'verified',
        transitionOrdinal: 2,
        occurredAt: '2026-10-01T04:00:00.000Z',
      },
    });
    const answer = await resolveReleaseRequirements({
      requirements: [
        requirement(),
        ReleaseRequirementSchema.parse({
          task: requirement().task,
          project: 'library',
          registry: 'npm',
          package: '@example/library',
          version: '3.0.0',
        }),
      ],
      readPage: ({ cursor, limit }) =>
        readTaskResultPublicationPage({ root, cursor, limit }),
    });
    expect(answer.results[0]).toMatchObject({
      status: 'waiting',
      reason: 'task-result-mapping-absent',
    });
    expect(answer.results[1]?.status).toBe('satisfied');
  }));

test('excluded/reverted package files, foreign registry/source, local tarball and changed published bytes refuse', async () =>
  fixture(async (root) => {
    await expect(
      candidate(
        root,
        '@example/reverted',
        '2.0.0',
        RESULT,
        'export const accepts = () => true;\n',
      ),
    ).rejects.toThrow('excluded-or-reverted');
    const built = await candidate(root);
    const input = {
      builds: built.builds,
      buildEventId: built.frozen.eventId,
      publicationEventId: built.published.eventId,
      now: clock,
    };
    const verify = (receipt: unknown, archiveUrl: string) =>
      verifyPublishedTaskResults({
        ...input,
        registryObserver: {
          observe: async () => ({ status: 'published', receipt, archiveUrl }),
        },
      });
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response('changed registry bytes'),
    });
    try {
      const url = `http://127.0.0.1:${server.port}/`;
      expect(
        await verify({ ...built.receipt, package: '@example/foreign' }, url),
      ).toMatchObject({ status: 'refused', reason: 'registry-receipt-foreign' });
      expect(
        await verify(
          { ...built.receipt, sourceSha: built.receipt.sourceSha.slice(0, 7) },
          url,
        ),
      ).toMatchObject({ status: 'refused', reason: 'registry-receipt-invalid' });
      expect(await verify(built.receipt, `file://${built.archivePath}`)).toMatchObject({
        status: 'refused',
        reason: 'registry-receipt-invalid',
      });
      expect(await verify(built.receipt, url)).toMatchObject({
        status: 'refused',
        reason: 'published-bytes-mismatch',
      });
      expect(
        await verifyPublishedTaskResults({
          ...input,
          registryObserver: { observe: async () => ({ status: 'absent' }) },
        }),
      ).toMatchObject({ status: 'not-published' });
      expect(
        await verifyPublishedTaskResults({
          ...input,
          registryObserver: {
            observe: async () => {
              throw new Error('secret internal provider detail');
            },
          },
        }),
      ).toEqual({ status: 'unavailable', reason: 'registry-unavailable' });
    } finally {
      await server.stop(true);
    }
    await expect(
      readTaskResultPackageFile(built.archivePath, '../state'),
    ).rejects.toThrow();
    expect(
      (await readTaskResultPackageFile(built.archivePath, 'package.json')).toString(),
    ).not.toContain(
      RESULT.task.kind === 'work-item' ? RESULT.task.id : 'private-address',
    );
  }));

test('full journal search spans pages; retention and corrupt evidence remain unavailable', async () =>
  fixture(async (root) => {
    const built = await candidate(root);
    const server = Bun.serve({ port: 0, fetch: () => new Response(built.bytes) });
    try {
      await observeTaskResultPublication({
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
        now: clock,
      });
      for (let index = 0; index < 502; index++)
        await appendObservationEvent(root, {
          eventId: `unrelated-${index}`,
          eventType: 'example.measurement/v1',
          occurredAt: '2026-10-01T05:00:00.000Z',
          observation: built.run.identity,
          invocationId: built.run.invocationId,
          attemptId: null,
          sha: built.run.sha,
          payload: { measured: index },
        });
      const answer = await resolveReleaseRequirements({
        requirements: [requirement()],
        readPage: ({ cursor, limit }) =>
          readTaskResultPublicationPage({ root, cursor, limit }),
      });
      expect(answer.pagesRead).toBe(2);
      expect(answer.results[0]?.status).toBe('satisfied');
      const page = await readObservationJournal({ runtimeRoot: root });
      if (page.status !== 'ok') throw new Error('expected journal');
      const mapping = page.records.find((record) =>
        Reflect.get(record.payload.evidence ?? {}, 'taskResults'),
      );
      if (!mapping) throw new Error('expected stored mapping');
      const file = path.join(roots(root).entries, `${mapping.cursor}.json`);
      const raw = await readFile(file, 'utf8');
      await writeFile(file, raw.replace(RESULT.implementationId, crypto.randomUUID()));
      expect(await readTaskResultPublicationPage({ root })).toMatchObject({
        status: 'unavailable',
        reason: 'incomplete-link',
      });
      await writeFile(file, raw);
      await compactObservationJournal({ runtimeRoot: root, retain: 10 });
      expect(
        (
          await resolveReleaseRequirements({
            requirements: [requirement()],
            readPage: ({ cursor, limit }) =>
              readTaskResultPublicationPage({ root, cursor, limit }),
          })
        ).results[0],
      ).toMatchObject({ status: 'unavailable', reason: 'history-expired' });
    } finally {
      await server.stop(true);
    }
  }));
