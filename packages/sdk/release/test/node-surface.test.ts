import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { releaseNodeEvidence } from '../src/engine/release-node-evidence.ts';
import { assignNodeIdentity } from '../src/host-apps/node-identity.ts';
import { readNodePlane } from '../src/node/read/plane-read.ts';
import {
  CURRENT_NODE_SURFACE,
  classifyNodeSurface,
  describeNodeSurfaceRefusal,
  NodeSurfaceSchema,
  nodeSurfaceFile,
  publishNodeSurface,
  readInstalledNodeSurface,
  readInstalledNodeSurfaceOutcome,
} from '../src/node/update/surface.ts';

const tempRoot = temporaryRoots();

async function stateRoot(): Promise<string> {
  const root = await tempRoot('devkit-node-surface-');
  return root;
}

const node = NodeSurfaceSchema.parse({
  schema: 'node-surface/v1',
  major: 2,
  minor: 3,
  minimumMajor: 2,
});

describe('the surface this build offers', () => {
  test('offers route prefixes at minor 6 and still accepts node-epoch clients asking for 4', () => {
    expect(CURRENT_NODE_SURFACE).toMatchObject({ major: 1, minor: 6 });
    expect(
      classifyNodeSurface({ node: CURRENT_NODE_SURFACE, project: { major: 1, minor: 4 } })
        .status,
    ).toBe('compatible');
    expect(
      classifyNodeSurface({
        node: NodeSurfaceSchema.parse({ ...CURRENT_NODE_SURFACE, minor: 3 }),
        project: { major: 1, minor: 4 },
      }).status,
    ).toBe('surface-incompatible');
  });

  test('refuses a prefix-dependent client on surface 1.5 and admits it on 1.6', () => {
    const project = { major: 1, minor: 6 };
    expect(
      classifyNodeSurface({
        node: { major: 1, minor: 5, minimumMajor: 1, schema: 'node-surface/v1' },
        project,
      }),
    ).toMatchObject({ status: 'surface-incompatible', reason: 'project-newer' });
    expect(classifyNodeSurface({ node: CURRENT_NODE_SURFACE, project }).status).toBe(
      'compatible',
    );
    expect(
      classifyNodeSurface({ node: CURRENT_NODE_SURFACE, project: { major: 1, minor: 5 } })
        .status,
    ).toBe('compatible');
  });
});

describe('node surface compatibility', () => {
  test('accepts a project asking for exactly what the node offers', () => {
    expect(classifyNodeSurface({ node, project: { major: 2, minor: 3 } }).status).toBe(
      'compatible',
    );
  });

  test('accepts a project asking for less than the node offers', () => {
    expect(classifyNodeSurface({ node, project: { major: 2, minor: 0 } }).status).toBe(
      'compatible',
    );
  });

  test('refuses a project newer than the node, naming both sides', () => {
    const verdict = classifyNodeSurface({ node, project: { major: 2, minor: 4 } });

    expect(verdict).toMatchObject({
      status: 'surface-incompatible',
      reason: 'project-newer',
    });
    if (verdict.status !== 'surface-incompatible') throw new Error('unreachable');
    expect(verdict.detail).toContain('project targets surface 2.4');
    expect(verdict.detail).toContain('this node offers 2.3');
    expect(describeNodeSurfaceRefusal(verdict)).toContain('Upgrade the node surface');
  });

  test('refuses a project older than the oldest surface the node accepts', () => {
    const verdict = classifyNodeSurface({ node, project: { major: 1, minor: 9 } });

    expect(verdict).toMatchObject({
      status: 'surface-incompatible',
      reason: 'project-older-than-supported',
    });
  });

  /*
   * While the engine is vendored the project pins it by construction, so an
   * undeclared surface cannot surprise anyone. Removing vendoring is what makes
   * silence dangerous, and that is exactly when the refusal turns on.
   */
  test('tolerates an undeclared surface while the engine is vendored', () => {
    expect(classifyNodeSurface({ node, project: null }).status).toBe('compatible');
  });

  test('refuses an undeclared surface once the node owns the engine', () => {
    const verdict = classifyNodeSurface({
      node,
      project: null,
      enforcement: 'node-owned-engine',
    });

    expect(verdict).toMatchObject({
      status: 'surface-incompatible',
      reason: 'not-declared',
    });
    if (verdict.status !== 'surface-incompatible') throw new Error('unreachable');
    expect(describeNodeSurfaceRefusal(verdict)).toContain('Declare nodeSurface');
  });

  /* The pre-release check and the release itself must never disagree. */
  test('answers identically for the same input whoever asks', () => {
    const input = { node, project: { major: 2, minor: 9 } };

    expect(classifyNodeSurface(input)).toEqual(classifyNodeSurface(input));
  });
});

describe('installed node surface', () => {
  test('is published by the installer and read back exactly', async () => {
    const root = await stateRoot();

    const published = await publishNodeSurface(root);

    expect(published).toEqual(CURRENT_NODE_SURFACE);
    expect(await readInstalledNodeSurface(root)).toEqual(CURRENT_NODE_SURFACE);
  });

  test('falls back to this build for a node that predates the file', async () => {
    expect(await readInstalledNodeSurface(await stateRoot())).toEqual(
      CURRENT_NODE_SURFACE,
    );
  });

  /*
   * Absence and corruption are different in kind. Corruption used to read as the
   * current surface too, which turned unknown compatibility into permission —
   * and a contract that exists to refuse is voided by the one path where it
   * cannot.
   */
  test('refuses corrupt bytes instead of reading them as permission', async () => {
    const root = await stateRoot();
    await writeFile(nodeSurfaceFile(root), '{ not json');

    expect(await readInstalledNodeSurfaceOutcome(root)).toEqual({ status: 'corrupt' });
    await expect(readInstalledNodeSurface(root)).rejects.toThrow(/surface-unreadable/);
  });

  test('still says absence is this build, and says which of the two it is', async () => {
    const root = await stateRoot();

    expect(await readInstalledNodeSurfaceOutcome(root)).toEqual({
      status: 'absent',
      surface: CURRENT_NODE_SURFACE,
    });
    const installed = await stateRoot();
    await publishNodeSurface(installed);
    expect(await readInstalledNodeSurfaceOutcome(installed)).toMatchObject({
      status: 'installed',
    });
  });
});

describe('the same verdict, asked before the release', () => {
  /*
   * The verdict was made a pure function so both callers could not drift apart,
   * and then only one caller existed: a command. The command is gone — the data
   * it read is `node-plane-read` on the observation contract, and the verdict it
   * computed is this function, exported for a reader to apply locally. Asking
   * beforehand no longer costs a round trip at all.
   */
  test('answers what activation would answer, without touching the machine', async () => {
    const root = await stateRoot();
    await publishNodeSurface(root);

    const plane = await readNodePlane({
      stateRoot: root,
      binRoot: path.join(root, 'bin'),
      libraryRoot: path.join(root, 'lib'),
      freshness: async () => {
        throw new Error('unresolvable');
      },
    });
    if (!plane.surface) throw new Error('a published surface must be readable');

    expect(plane.installed).toBe('installed');
    expect(
      classifyNodeSurface({ node: plane.surface, project: { major: 1, minor: 0 } })
        .status,
    ).toBe('compatible');
    /* The same refusal activation reaches, from the same function and the same data. */
    const refusal = classifyNodeSurface({
      node: plane.surface,
      project: { major: 9, minor: 0 },
    });
    expect(refusal.status).toBe('surface-incompatible');
    if (refusal.status !== 'surface-incompatible') throw new Error('unreachable');
    expect(describeNodeSurfaceRefusal(refusal)).toContain('surface-incompatible');
    expect(
      classifyNodeSurface({
        node: await readInstalledNodeSurface(root),
        project: { major: 9, minor: 0 },
      }).status,
    ).toBe('surface-incompatible');
  });

  /*
   * An unreadable surface is not permission to proceed, and it is not a surface
   * either. The command answered `surface-unreadable` and exited 1; the read
   * answers `corrupt` with no surface at all, so there is nothing for a caller
   * to mistake for a contract version.
   */
  test('refuses to read a corrupt surface as permission', async () => {
    const root = await stateRoot();
    await writeFile(nodeSurfaceFile(root), '{ not json');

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

  test('tolerates an undeclared surface while vendored and refuses it when the node owns the engine', async () => {
    const root = await stateRoot();
    await publishNodeSurface(root);
    const node = await readInstalledNodeSurface(root);

    expect(classifyNodeSurface({ node, project: null }).status).toBe('compatible');
    expect(
      classifyNodeSurface({ node, project: null, enforcement: 'node-owned-engine' })
        .status,
    ).toBe('surface-incompatible');
  });
});

describe('the release evidence names the node it happened on', () => {
  /*
   * Both facts existed on disk and neither reached the document written to
   * answer questions afterwards. An unreadable surface stays unknown rather
   * than being replaced by the version this build happens to offer — that
   * substitution would turn a gap into a false answer.
   */
  test('reads the identity and the surface, and says unknown when it cannot', async () => {
    const installed = await stateRoot();
    await assignNodeIdentity({
      stateRoot: installed,
      requestedNodeId: 'node-alpha',
      version: '0.19.0',
    });
    await publishNodeSurface(installed);
    const bare = await stateRoot();
    const damaged = await stateRoot();
    await writeFile(nodeSurfaceFile(damaged), '{ not json');

    expect(await releaseNodeEvidence(installed)).toMatchObject({
      nodeId: 'node-alpha',
      surface: { major: 1, minimumMajor: 1 },
    });
    expect(await releaseNodeEvidence(bare)).toEqual({ nodeId: null, surface: null });
    expect(await releaseNodeEvidence(damaged)).toMatchObject({ surface: null });
  });
});
