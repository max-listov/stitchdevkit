import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type NodePlaneReadResult,
  nodePlaneRevision,
  readNodePlane,
} from '../src/node/read/plane-read.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-node-plane-read-');
  await mkdir(root, { recursive: true });
  return root;
}

/**
 * One reader answers discovery, so the answer has to survive what it reads.
 *
 * Each of the five facts comes from a different file and each can be missing on
 * its own: a node that never wrote a surface, a plane that was never published,
 * an engine whose freshness cannot be resolved. Reported together, one absence
 * used to be able to stand in for five readable facts — and the status
 * vocabulary was guessed rather than read, so the enum here accepted a word the
 * surface reader never produces. That shipped as far as the gates.
 */
describe('the node plane a consumer reads', () => {
  test('an unwritten surface is absent, not unreadable, and the rest still answers', async () => {
    const root = await stateRoot();

    const plane = await readNodePlane({
      stateRoot: root,
      binRoot: path.join(root, 'bin'),
      libraryRoot: path.join(root, 'lib'),
      freshness: async () => {
        throw new Error('engine freshness is unresolvable here');
      },
    });

    expect(plane.installed).toBe('absent');
    expect(plane.surface).not.toBeNull();
    /* Unresolvable is `null`, which is «I could not tell» and not a verdict. */
    expect(plane.engineFreshness).toBeNull();
    expect(plane.nodePlane).toBeNull();
    expect(plane.exports.entries.length).toBeGreaterThan(0);
  });

  /*
   * The status the schema is written against, taken from the reader rather than
   * from memory. A surface that is on disk and parses reports `installed`; the
   * first version of this module declared `present`, which nothing produces, so
   * every node with a real surface would have failed to answer at all.
   */
  test('a written surface reports the status its reader actually returns', async () => {
    const root = await stateRoot();
    await writeFile(
      path.join(root, 'node-surface.json'),
      `${JSON.stringify({
        schema: 'node-surface/v1',
        major: 1,
        minor: 0,
        minimumMajor: 1,
      })}\n`,
    );

    const plane = await readNodePlane({
      stateRoot: root,
      binRoot: path.join(root, 'bin'),
      libraryRoot: path.join(root, 'lib'),
      freshness: async () => {
        throw new Error('unresolvable');
      },
    });

    expect(plane.installed).toBe('installed');
    expect(plane.surface?.major).toBe(1);
  });

  /* A surface that cannot be read carries no fields, and says so rather than substituting one. */
  test('an unreadable surface reports no surface', async () => {
    const root = await stateRoot();
    await writeFile(path.join(root, 'node-surface.json'), 'not json\n');

    const plane = await readNodePlane({
      stateRoot: root,
      binRoot: path.join(root, 'bin'),
      libraryRoot: path.join(root, 'lib'),
      freshness: async () => {
        throw new Error('unresolvable');
      },
    });

    expect(plane.installed).toBe('corrupt');
    expect(plane.surface).toBeNull();
  });
});

describe('the node plane semantic revision', () => {
  const surface: NonNullable<NodePlaneReadResult['surface']> = {
    schema: 'node-surface/v1',
    major: 1,
    minor: 2,
    minimumMajor: 1,
  };
  const freshness: NonNullable<NodePlaneReadResult['engineFreshness']> = {
    schema: 'node-engine-freshness/v1',
    status: 'current',
    installedVersion: '0.166.0',
    authorityVersion: '0.166.0',
    authorityRevision: 302,
    authorityReleaseDigest: 'a'.repeat(64),
    checkedAt: '2026-09-27T01:00:00.000Z',
    detail: '0.166.0 is current relative to authority 0.166.0',
  };
  const manifest: NonNullable<NodePlaneReadResult['nodePlane']> = {
    schema: 'node-plane-manifest/v1',
    nodeId: 'node-alpha',
    revision: 1,
    engineVersion: '0.166.0',
    plane: {
      invocation: 'on-demand-multicall',
      managerRead: 'batched-rpc',
      residentDaemon: true,
    },
    residentRead: null,
    capabilities: [],
    lifecycle: {
      delivery: 'cursor-read',
      topic: null,
      binding: { status: 'not-configured', adapter: null },
    },
    logFollow: {
      operation: 'node-release-log-follow',
      profile: 'release-log-follow',
      stableCursor: true,
    },
    publishedAt: '2026-09-27T00:00:00.000Z',
  };
  const base: NodePlaneReadResult = {
    schema: 'node-plane-read/v1',
    installed: 'installed',
    surface,
    version: '0.166.0',
    engineFreshness: freshness,
    nodePlane: manifest,
    exports: {
      schema: 'node-export-inventory/v1',
      entries: [],
      readCommands: [],
      mutatingCommands: [],
    },
  };

  const revision = (plane: NodePlaneReadResult, caller = 'reader') =>
    nodePlaneRevision({ generation: 'owner-generation', caller, plane });

  test('excludes the observation clock but invalidates every discovery fact', () => {
    expect(
      revision({
        ...base,
        engineFreshness: {
          ...freshness,
          checkedAt: '2026-09-27T01:00:15.000Z',
        },
      }),
    ).toBe(revision(base));

    const changes: NodePlaneReadResult[] = [
      { ...base, version: '0.167.0' },
      { ...base, surface: { ...surface, minor: 3 } },
      {
        ...base,
        engineFreshness: { ...freshness, status: 'behind' },
      },
      { ...base, nodePlane: { ...manifest, revision: 2 } },
      {
        ...base,
        exports: { ...base.exports, readCommands: ['node-plane-read'] },
      },
      { ...base, installed: 'corrupt', surface: null },
      { ...base, nodePlane: null },
    ];
    expect(
      changes.map((value) => revision(value)).every((value) => value !== revision(base)),
    ).toBeTrue();
    expect(revision(base, 'another-reader')).not.toBe(revision(base));
  });
});
