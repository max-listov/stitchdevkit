import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from 'stitchdevkit';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { LauncherEvidenceSchema } from '../src/artifact/launcher-evidence.ts';
import { recordPreAdmissionFailure } from '../src/artifact/launcher-pre-admission.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../src/contract/observation.ts';
import { HostAppsCatalogSchema } from '../src/host-apps/contract.ts';
import { assertObservationJournalFollowed } from '../src/node/observation/journal-regression-read.ts';
import { runObservationJournalResealCli } from '../src/node/observation/journal-reseal-cli.ts';
import {
  appendObservationEvent,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';
import {
  type NodeReleaseObservationPage,
  NodeReleaseObservationPageSchema,
} from '../src/node/observation/release-contract.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { ReleaseLifecycleEventSchema } from '../src/release/lifecycle-events-contract.ts';

const tempRoot = temporaryRoots();

function identity(projectId: string): ReleaseObservationIdentity {
  return ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId,
    deploymentId: 'primary',
    environment: 'production',
  });
}

/** One release's lifecycle event of a deployment, told apart from every other by `ordinal`. */
function lifecycle(observation: ReleaseObservationIdentity, ordinal: number) {
  return ReleaseLifecycleEventSchema.parse({
    eventId: `release-lifecycle-${createHash('sha256').update(`${observation.projectId}-${ordinal}`).digest('hex')}`,
    eventType: 'release.lifecycle/v1',
    occurredAt: `2026-11-12T0${ordinal}:00:00.000Z`,
    observation,
    invocationId: `10000000-0000-4000-8000-00000000000${ordinal}`,
    attemptId: null,
    sha: 'a'.repeat(40),
    payload: {
      schemaVersion: 1,
      releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
      phase: 'operator',
      state: 'running',
      operatorStage: 'repository',
      productionStage: null,
      transitionOrdinal: 1,
      evidence: { kind: 'result', path: null },
      logArtifact: null,
    },
  });
}

function projects(page: NodeReleaseObservationPage): string[] {
  return page.status === 'ok'
    ? page.records.map((record) => record.identity.projectId)
    : [];
}

async function node() {
  const root = await tempRoot('journal-begun-again-');
  const catalogFile = path.join(root, 'catalog.json');
  const stateRoot = path.join(root, 'observation');
  const site = identity('site');
  const chat = identity('chat');
  const siteRoot = path.join(root, 'site');
  const chatRoot = path.join(root, 'chat');
  await mkdir(siteRoot);
  await mkdir(chatRoot);
  await writeFile(
    catalogFile,
    canonicalJson(
      HostAppsCatalogSchema.parse({
        schema: 'host-apps-catalog/v1',
        revision: 1,
        deployments: [site, chat].map((one) => ({
          identity: one,
          runtimeRoot: one === site ? siteRoot : chatRoot,
          targets: [],
          routes: [],
          releases: [],
          ownedSystemdTargets: [],
          registeredAt: '2026-11-12T00:00:00.000Z',
        })),
      }),
    ),
  );
  const exporter = createNodeReleaseObservationExporter({ stateRoot, catalogFile });
  const read = async (after: string | null) =>
    NodeReleaseObservationPageSchema.parse(await exporter.read({ after, limit: 50 }));

  return { stateRoot, catalogFile, site, chat, siteRoot, chatRoot, exporter, read };
}

/*
 * A deployment's root removed by hand, and made again by its next release, once held the release
 * history of every deployment of the node for seven hours: the source stood `unavailable`, the
 * journal begun again reached below what the node had read, and the only way out was to retire a
 * deployment that still released. Now the boundary holds its own source only — a consumer that
 * acknowledges it reads every other source on — the page names the owner's command, a release
 * refuses to write into such a journal with that command, and the command seals the loss behind an
 * explicit `gap` and follows the new journal from its first record.
 */
test('a journal begun again holds only its own source, and its owner seals the loss to release on', async () => {
  const { stateRoot, catalogFile, site, chat, siteRoot, chatRoot, exporter, read } =
    await node();
  for (const ordinal of [1, 2, 3])
    await appendObservationEvent(siteRoot, lifecycle(site, ordinal));
  await appendObservationEvent(chatRoot, lifecycle(chat, 1));
  await exporter.reconcile();
  const first = await read(null);
  if (first.status !== 'ok' || !first.nextCursor)
    throw new Error('the first page is read');
  expect(projects(first).sort()).toEqual(['chat', 'site', 'site', 'site']);

  /* The root is removed; the other deployment releases on; the next release makes the root again. */
  await rm(siteRoot, { recursive: true });
  await exporter.reconcile();
  await appendObservationEvent(chatRoot, lifecycle(chat, 2));
  await mkdir(siteRoot);
  await appendObservationEvent(siteRoot, lifecycle(site, 4));
  await exporter.reconcile();

  /* The boundary names what repairs it; the source's new record is not taken past it. */
  const boundary = await read(first.nextCursor);
  expect(boundary).toMatchObject({
    status: 'unavailable',
    identity: site,
    reason: 'source-unavailable',
    repairCommand:
      'observation-journal-reseal --project site --deployment primary --environment production',
  });
  if (boundary.status !== 'unavailable' || !boundary.cursor)
    throw new Error('the boundary has a cursor');
  /* Acknowledged, it holds its own source only: the other deployment's release is read on. */
  const after = await read(boundary.cursor);
  expect(projects(after)).toEqual(['chat']);
  if (after.status !== 'ok' || !after.nextCursor)
    throw new Error('the page after is read');

  /* A release would begin a journal the node would lose; it is refused with the owner's command. */
  await expect(
    assertObservationJournalFollowed({
      stateRoot,
      identity: site,
      runtimeRoot: siteRoot,
    }),
  ).rejects.toThrow(
    'node-observation-journal-regressed: this node read the release journal of site/primary/production through v1-00000000000000000003',
  );
  await expect(
    assertObservationJournalFollowed({
      stateRoot,
      identity: chat,
      runtimeRoot: chatRoot,
    }),
  ).resolves.toBeUndefined();

  /* The owner seals the loss: a gap names where the new journal starts, and it is followed from there. */
  const said: string[] = [];
  const args = [
    '--project',
    'site',
    '--deployment',
    'primary',
    '--environment',
    'production',
  ];
  /* The preview says what the reseal does and seals nothing: the boundary is still the next page. */
  const index = await readFile(path.join(stateRoot, 'index.json'), 'utf8');
  expect(
    await runObservationJournalResealCli({
      args: [...args, '--dry-run'],
      stateRoot,
      catalogFile,
      write: (line) => said.push(line),
    }),
  ).toBe(0);
  expect(said.splice(0)).toEqual([
    'observation-journal-reseal --dry-run: would seal what the node read through v1-00000000000000000003 and follow the journal from v1-00000000000000000001; nothing was changed',
  ]);
  expect(await readFile(path.join(stateRoot, 'index.json'), 'utf8')).toBe(index);
  expect(
    await runObservationJournalResealCli({
      args,
      stateRoot,
      catalogFile,
      write: (line) => said.push(line),
    }),
  ).toBe(0);
  expect(said).toEqual([
    '✓ sealed what the node read through v1-00000000000000000003; the node follows the journal from v1-00000000000000000001',
  ]);
  await exporter.reconcile();
  const gap = await read(after.nextCursor);
  expect(gap).toMatchObject({
    status: 'gap',
    identity: site,
    reason: 'source-record-missing',
    firstAvailableOwnerCursor: 'v1-00000000000000000001',
  });
  if (gap.status !== 'gap') throw new Error('the gap is read');
  expect(projects(await read(gap.cursor))).toEqual(['site']);
  await expect(
    assertObservationJournalFollowed({
      stateRoot,
      identity: site,
      runtimeRoot: siteRoot,
    }),
  ).resolves.toBeUndefined();

  /* A journal that did not go back is not resealed: nothing the node has not read is hidden. */
  said.length = 0;
  expect(
    await runObservationJournalResealCli({
      args,
      stateRoot,
      catalogFile,
      write: (line) => said.push(line),
    }),
  ).toBe(1);
  expect(said[0]).toStartWith('✗ observation-journal-reseal refused (journal-intact)');
});

/*
 * A root removed and made again between two passes of the node was never seen missing: no boundary
 * was written, and the node read the new journal on from the old cursor, losing its first records
 * without a word. The journal that went back holds its source all the same.
 */
test('a journal begun again between two passes holds its source as well', async () => {
  const { site, siteRoot, chatRoot, chat, exporter, read } = await node();
  for (const ordinal of [1, 2])
    await appendObservationEvent(siteRoot, lifecycle(site, ordinal));
  await appendObservationEvent(chatRoot, lifecycle(chat, 1));
  await exporter.reconcile();
  const first = await read(null);
  if (first.status !== 'ok' || !first.nextCursor)
    throw new Error('the first page is read');
  await rm(siteRoot, { recursive: true });
  await mkdir(siteRoot);
  await appendObservationEvent(siteRoot, lifecycle(site, 3));
  await exporter.reconcile();
  expect(await read(first.nextCursor)).toMatchObject({
    status: 'unavailable',
    identity: site,
    repairCommand:
      'observation-journal-reseal --project site --deployment primary --environment production',
  });
});

/*
 * The refusal of a release into a journal that went back is itself a failed run, and the launcher's
 * guardian files it. Filed as an event into that journal, it carried a journal one record short of
 * what the node read back to the node's cursor: the regression could no longer be seen, the reseal
 * the refusal named answered `journal-intact`, and the node would never read the new journal's first
 * records. The attempt is kept; the event is not written there, and the reseal the refusal names passes.
 */
test('a run refused for a journal that went back writes nothing into it', async () => {
  const { stateRoot, catalogFile, site, siteRoot, exporter } = await node();
  for (const ordinal of [1, 2, 3])
    await appendObservationEvent(siteRoot, lifecycle(site, ordinal));
  await exporter.reconcile();
  await rm(siteRoot, { recursive: true });
  await mkdir(siteRoot);
  for (const ordinal of [4, 5])
    await appendObservationEvent(siteRoot, lifecycle(site, ordinal));

  const invocationId = '20000000-0000-4000-8000-000000000001';
  const sha = 'b'.repeat(40);
  const refused = await recordPreAdmissionFailure({
    runtimeRoot: siteRoot,
    launcher: LauncherEvidenceSchema.parse({
      schema: 'release-launcher-evidence/v1',
      invocationId,
      sha,
      state: 'terminal',
      acceptedAt: '2026-11-12T10:00:00.000Z',
      updatedAt: '2026-11-12T10:00:01.000Z',
      pid: null,
      processIdentity: null,
      exitCode: 1,
      phase: 'engine',
      diagnosticRef: `lla1_${invocationId}`,
      stderrBytes: 10,
      stderrComplete: true,
      stderrSha256: null,
      refusal: {
        schema: 'release-launcher-refusal/v1',
        code: 'node-observation-journal-regressed',
        detail:
          'node-observation-journal-regressed: this node read the release journal of site/primary/production through v1-00000000000000000003',
      },
    }),
    observation: site,
    observationStateRoot: stateRoot,
    launcherRoot: path.join(siteRoot, 'state/runtime/launchers', invocationId),
  });
  expect(refused).toBe('recorded');
  const journal = await readObservationJournal({ runtimeRoot: siteRoot });
  if (journal.status !== 'ok') throw new Error(`journal ${journal.status}`);
  expect(journal.records).toHaveLength(2);

  const said: string[] = [];
  expect(
    await runObservationJournalResealCli({
      args: [
        '--project',
        'site',
        '--deployment',
        'primary',
        '--environment',
        'production',
      ],
      stateRoot,
      catalogFile,
      write: (line) => said.push(line),
    }),
  ).toBe(0);
  expect(said[0]).toStartWith(
    '✓ sealed what the node read through v1-00000000000000000003',
  );
});
