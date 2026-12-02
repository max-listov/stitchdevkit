import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { RESIDENT_READ_OPERATIONS } from '../src/node/read/plane-manifest.ts';
import { readNodePublications } from '../src/node/release/publication-registry.ts';
import {
  type NodePublication,
  RETAINED_PUBLICATIONS,
  recordNodePublication,
} from './fixtures/node-publication-record.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-publications-');
  return root;
}

function publication(overrides: Partial<NodePublication> = {}): NodePublication {
  return {
    version: '0.28.0',
    candidateSha: 'c'.repeat(40),
    channel: 'stable',
    boundary: 'release-verified',
    verified: true,
    tagObject: 'd'.repeat(40),
    suiteDigest: 'e'.repeat(64),
    channelRevision: 35,
    sealedAt: '2026-08-25T15:00:00Z',
    recordedAt: '2026-08-25T15:05:00Z',
    ...overrides,
  };
}

/**
 * The release lane carries deployments. Publishing the suite runs a different
 * state machine with no runtime root, no activation and no rollback target, and
 * its evidence was durable, signed and readable only by root — so the release
 * that produces everything else appeared nowhere at all.
 */
describe('a node reports the publications it made', () => {
  test('a verified publication is readable with its channel revision', async () => {
    const root = await stateRoot();

    await recordNodePublication({ stateRoot: root, publication: publication() });
    expect((await readNodePublications(root)).publications[0]).toMatchObject({
      version: '0.28.0',
      verified: true,
      channelRevision: 35,
    });
  });

  /* The refusals are the half nobody could see without reading files as root. */
  test('a publication that stopped carries the boundary it stopped at', async () => {
    const root = await stateRoot();

    await recordNodePublication({
      stateRoot: root,
      publication: publication({
        boundary: 'gates-running',
        verified: false,
        tagObject: null,
        suiteDigest: null,
        channelRevision: null,
        detail: 'a layer fell below its floor',
      }),
    });
    const registry = await readNodePublications(root);

    expect(registry.publications[0]).toMatchObject({
      boundary: 'gates-running',
      detail: 'a layer fell below its floor',
    });
  });

  /**
   * A version retried after a corrected candidate has one outcome, not a pile
   * of attempts whose order a reader has to reconstruct.
   */
  test('retrying a version replaces its row rather than stacking one', async () => {
    const root = await stateRoot();
    await recordNodePublication({
      stateRoot: root,
      publication: publication({ verified: false, boundary: 'gates-running' }),
    });

    await recordNodePublication({ stateRoot: root, publication: publication() });
    const registry = await readNodePublications(root);

    expect(registry.publications).toHaveLength(1);
    expect(registry.publications[0]?.verified).toBe(true);
  });

  /* A feed, not an archive: the newest are kept and the oldest fall off. */
  test('the feed stays bounded', async () => {
    const root = await stateRoot();
    for (let index = 0; index <= RETAINED_PUBLICATIONS; index += 1) {
      await recordNodePublication({
        stateRoot: root,
        publication: publication({ version: `0.${index}.0` }),
      });
    }

    const registry = await readNodePublications(root);

    expect(registry.publications).toHaveLength(RETAINED_PUBLICATIONS);
    expect(registry.publications[0]?.version).toBe(`0.${RETAINED_PUBLICATIONS}.0`);
  });

  test('a corrupt registry refuses rather than reporting no publications', async () => {
    const root = await stateRoot();
    await mkdir(path.join(root, 'runtime'), { recursive: true });
    await writeFile(path.join(root, 'runtime', 'publications.json'), '{ not json');

    await expect(readNodePublications(root)).rejects.toThrow(
      'node-publication-registry-corrupt',
    );
  });

  /* Nothing recorded is a readable answer, not an error. */
  test('a node that published nothing says so', async () => {
    const root = await stateRoot();
    const registry = await readNodePublications(root);

    /*
     * Empty and unimplemented used to look identical from outside — one
     * consumer read four registries answering `revision: 0` on a node running
     * five placements and concluded the feed did not exist. The command
     * answered that with a sentence; the contract answers it with a
     * declaration, because a node publishes the operations its reader serves
     * and a declared operation returning nothing is a fact, not a silence.
     */
    expect(registry).toEqual({
      schema: 'node-publications/v1',
      revision: 0,
      publications: [],
    });
    expect(RESIDENT_READ_OPERATIONS.map(String)).toContain('node-publications-read');
  });
});
