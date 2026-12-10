import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runGc } from '../src/runner/runner-gc.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

describe('runGc node context flags', () => {
  test('honors explicit --node-profile-file and --node-state-root and refuses a missing profile', async () => {
    const fixture = await createReleaseFixture();
    const root = await tempRoot('runner-gc-node-context-');
    const stateRoot = path.join(root, 'node-state');
    const profileFile = path.join(root, 'apps-profile.json');
    await mkdir(stateRoot, { recursive: true });
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'gc-node',
        environment: 'production',
        stateRoot,
      })}\n`,
    );

    const baseContext = {
      project: fixture.project,
      projectRoot: fixture.publisherRoot,
      capabilities: {},
    };

    await expect(
      runGc({
        ...baseContext,
        args: [
          'gc',
          '--sha',
          fixture.sha,
          '--node-profile-file',
          path.join(root, 'missing-profile.json'),
        ],
      }),
    ).rejects.toThrow('release-node-profile-unavailable');

    await expect(
      runGc({
        ...baseContext,
        args: [
          'gc',
          '--sha',
          fixture.sha,
          '--node-profile-file',
          profileFile,
          '--node-state-root',
          stateRoot,
        ],
      }),
    ).resolves.toBeUndefined();
  });
});
