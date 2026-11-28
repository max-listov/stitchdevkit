import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readDeclaredReleaseContent, readPublicationRuns } from 'stitchdevkit/release';
import { runPublicationRunsRead } from '../packages/sdk/release/src/publication/runs-read-cli.ts';
import {
  commitReleaseContentFixture,
  initializeReleaseContentFixture,
} from '../packages/sdk/release/test/fixtures/release-content.ts';
import { canonicalDigest } from '../packages/sdk/src/canonical-json.ts';
import { RELEASE_TRANSACTION_STAGES } from '../scripts/release-transaction/contract.ts';
import {
  loadOrCreateReleaseState,
  type ReleaseJournalIdentity,
  transitionReleaseState,
} from '../scripts/release-transaction/journal.ts';
import { publicationIdentityFromDeclaration } from '../scripts/release-transaction/publication-identity.ts';
import { projectCanonicalReleaseTransition } from '../scripts/release-transaction/publication-projection.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

/** The checkout this repository is, which is where its declaration lives. */
const repositoryRoot = path.resolve(import.meta.dir, '..');

const tempRoot = temporaryRoots();

test('a suite seals content into the durable transaction and native reader keeps it after the next release', async () => {
  const source = await tempRoot('release-content-suite-');
  const sha = await initializeReleaseContentFixture(source);
  const releaseContent = await readDeclaredReleaseContent({
    repositoryRoot: source,
    sha,
  });
  const { identity, publicationRoot } = await fixture();
  const sealed = {
    ...identity,
    version: '1.2.3',
    candidateSha: sha,
    repositoryRoot: source,
    releaseContent,
  };
  let state = await loadOrCreateReleaseState(sealed);
  for (const stage of RELEASE_TRANSACTION_STAGES.slice(1))
    state = await transitionReleaseState(sealed, state, stage);
  expect(state.releaseContent).toEqual(releaseContent);
  await commitReleaseContentFixture(source, '1.2.4', '2026.10.08.3');
  await loadOrCreateReleaseState(sealed);
  let native: unknown;
  expect(
    await runPublicationRunsRead({
      root: publicationRoot,
      args: ['--version', '1.2.3'],
      write: (bytes) => {
        native = JSON.parse(bytes);
      },
    }),
  ).toBe(0);
  expect(native).toMatchObject({
    complete: true,
    runs: [{ sha, state: 'verified', releaseContent }],
  });
});

/** Whether a source types the project's identity by hand as a `projectId` literal. */
const namesProjectByHand = (source: string, name: string): boolean =>
  source.includes(`projectId: '${name}'`);

async function fixture(): Promise<{
  root: string;
  publicationRoot: string;
  identity: ReleaseJournalIdentity;
}> {
  const root = await tempRoot('stitchdevkit-release-projection-');
  const publicationRoot = path.join(root, 'publications');
  return {
    root,
    publicationRoot,
    identity: {
      root: path.join(root, 'transactions', '0.62.24'),
      version: '0.62.24',
      candidateSha: 'a'.repeat(40),
      intentDigest: canonicalDigest({ release: '0.62.24' }),
      sealedAt: '2026-08-29T01:00:00.000Z',
      expectedUid: process.getuid?.() ?? 0,
      publicationRoot,
    },
  };
}

describe('canonical release publication projection', () => {
  test('the run is visible while it runs and verified at its terminal transition', async () => {
    const { publicationRoot, identity } = await fixture();
    let state = await loadOrCreateReleaseState(identity);
    const live = await readPublicationRuns({ root: publicationRoot });
    expect(live.status).toBe('ok');
    if (live.status !== 'ok') throw new Error('Expected a readable publication page');
    expect(live.runs).toHaveLength(1);
    expect(live.runs[0]).toMatchObject({
      version: '0.62.24',
      state: 'running',
      stage: 'candidate-sealed',
      identity: await publicationIdentityFromDeclaration(repositoryRoot),
    });

    for (const stage of RELEASE_TRANSACTION_STAGES.slice(1)) {
      state = await transitionReleaseState(identity, state, stage);
    }
    const terminal = await readPublicationRuns({ root: publicationRoot });
    if (terminal.status !== 'ok')
      throw new Error('Expected a readable terminal publication page');
    expect(terminal.runs[0]).toMatchObject({
      version: '0.62.24',
      state: 'verified',
      stage: 'release-verified',
    });
    expect(terminal.runs[0]?.stages).toHaveLength(RELEASE_TRANSACTION_STAGES.length);

    const cursor = terminal.nextCursor;
    await loadOrCreateReleaseState(identity);
    const replayed = await readPublicationRuns({ root: publicationRoot });
    expect(replayed.status).toBe('ok');
    if (replayed.status !== 'ok') throw new Error('Expected a replayed publication page');
    expect(replayed.nextCursor).toBe(cursor);
    expect(replayed.runs[0]?.stages).toHaveLength(RELEASE_TRANSACTION_STAGES.length);
  });

  test('terminal failure replaces a running verdict without inventing success', async () => {
    const { publicationRoot, identity } = await fixture();
    const state = await loadOrCreateReleaseState(identity);
    await projectCanonicalReleaseTransition({
      publicationRoot,
      state,
      terminalOutcome: 'failed',
      occurredAt: '2026-08-29T01:01:00.000Z',
      detail: 'bun exited 1: 1 failed test(s): a gate test',
    });

    const page = await readPublicationRuns({ root: publicationRoot });
    if (page.status !== 'ok')
      throw new Error('Expected a readable failed publication page');
    expect(page.runs[0]).toMatchObject({
      state: 'failed',
      stage: 'candidate-sealed',
    });
    /* The failed transition carries why; the running one before it says nothing. */
    expect(page.runs[0]?.stages.at(-1)?.detail).toBe(
      'bun exited 1: 1 failed test(s): a gate test',
    );
    expect(page.runs[0]?.stages[0]?.detail).toBeUndefined();
  });

  test('publication journal failure cannot fail the canonical transition', async () => {
    const { root, identity } = await fixture();
    const blockedRoot = path.join(root, 'not-a-directory');
    await writeFile(blockedRoot, 'occupied\n');

    const state = await loadOrCreateReleaseState({
      ...identity,
      publicationRoot: blockedRoot,
    });
    expect(state.state).toBe('candidate-sealed');
  });

  test('retrying a failed cause keeps its first occurrence and another cause is retained separately', async () => {
    const { publicationRoot, identity } = await fixture();
    const state = await loadOrCreateReleaseState(identity);
    const failure = {
      publicationRoot,
      state,
      terminalOutcome: 'failed',
      detail: 'disk capacity refused',
    };
    const first = await projectCanonicalReleaseTransition({
      ...failure,
      occurredAt: '2026-08-29T01:01:00.000Z',
    });
    expect(
      await projectCanonicalReleaseTransition({
        ...failure,
        occurredAt: '2026-08-29T01:02:00.000Z',
      }),
    ).toBe(first);
    const second = await projectCanonicalReleaseTransition({
      ...failure,
      detail: 'a gate test failed',
      occurredAt: '2026-08-29T01:03:00.000Z',
    });
    expect(second).not.toBe(first);
    const page = await readPublicationRuns({ root: publicationRoot });
    if (page.status !== 'ok') throw new Error('Expected readable failure evidence');
    expect(page.runs[0]?.stages.slice(-2)).toMatchObject([
      { state: 'failed', occurredAt: '2026-08-29T01:01:00.000Z', detail: failure.detail },
      {
        state: 'failed',
        occurredAt: '2026-08-29T01:03:00.000Z',
        detail: 'a gate test failed',
      },
    ]);
    await expect(
      projectCanonicalReleaseTransition({
        ...failure,
        state: { ...state, candidateSha: 'b'.repeat(40) },
      }),
    ).rejects.toThrow('Observation source evidence collision');
  });
});

/*
 * The identity used to be three literals typed in two places, and `devkit` was
 * neither the repository key nor the product this repository declares. A
 * consumer aggregating the fleet saw one project arrive under two names.
 */
describe('a publication run belongs to the project the repository declares', () => {
  test('the project comes from the declaration, so changing the file changes the run', async () => {
    const root = await tempRoot('devkit-publication-identity-');
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/thing', project: 'a-different-product' },
      }),
    );
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ releaseUnits: [{ id: 'the-product', kind: 'suite' }] }),
    );

    expect(await publicationIdentityFromDeclaration(root)).toEqual({
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'a-different-product',
      registry: 'internal-origin',
      packageName: 'the-product',
    });
    expect((await publicationIdentityFromDeclaration(repositoryRoot)).projectId).toBe(
      'stitchdevkit',
    );
  });

  /*
   * A repository key carries a slash and a project id may not: `ProjectIdSchema`
   * is `/^[a-z0-9-]+$/`. So the product is the field, and its absence is a
   * refusal rather than a fallback to something invented here.
   */
  test('a checkout that declares no product refuses instead of inventing one', async () => {
    const nothing = await tempRoot('devkit-publication-none-');
    await expect(publicationIdentityFromDeclaration(nothing)).rejects.toThrow(
      /declares no \.passport\.json/,
    );

    const keyOnly = await tempRoot('devkit-publication-key-');
    await writeFile(
      path.join(keyOnly, '.passport.json'),
      JSON.stringify({ schemaVersion: 1, identity: { repositoryId: 'owner/thing' } }),
    );
    await expect(publicationIdentityFromDeclaration(keyOnly)).rejects.toThrow(
      /declares no identity\.project/,
    );
  });

  /*
   * The literal is what let the two places drift, so its absence is the thing
   * worth holding — a second copy typed later would pass every other test here.
   *
   * Only this repository's own names are searched for. A `projectId` literal is
   * ordinary in a fixture that invents a project of its own; what may not be
   * typed by hand is the one this repository already declares, and the `devkit`
   * that used to stand in its place.
   */
  test('the scan sees a typed identity and not another project or a declared one', () => {
    expect(namesProjectByHand("const id = { projectId: 'devkit' };", 'devkit')).toBe(
      true,
    );
    expect(namesProjectByHand("const id = { projectId: 'fixture-app' };", 'devkit')).toBe(
      false,
    );
    expect(
      namesProjectByHand('const id = { projectId: identity.projectId };', 'devkit'),
    ).toBe(false);
  });

  test('no working file names this project by hand', async () => {
    const ours = [
      (await publicationIdentityFromDeclaration(repositoryRoot)).projectId,
      'devkit',
    ];
    const searched = [
      'scripts',
      'packages/sdk/src',
      'packages/sdk/quality/src',
      'packages/sdk/release/src',
    ];
    const offenders: string[] = [];
    for (const directory of searched) {
      const files = new Bun.Glob('**/*.ts').scanSync({
        cwd: path.join(repositoryRoot, directory),
        absolute: true,
      });
      for (const file of files) {
        const source = await Bun.file(file).text();
        for (const name of ours) {
          if (namesProjectByHand(source, name)) {
            offenders.push(`${path.relative(repositoryRoot, file)}: ${name}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
