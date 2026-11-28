import { expect } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
  streamText,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ProjectRunProcessIdentitySchema } from '../src/run/project/project-run-contract.ts';

const tempRoot = temporaryRoots();

linuxTest(
  'a concurrent reader sees no identity until the complete process identity is published',
  async () => {
    const root = await tempRoot('project-run-identity-');
    const identityFile = path.join(root, 'identity.json');
    const manifest = path.join(root, 'launch.json');
    await writeFile(
      manifest,
      JSON.stringify({
        executable: '/usr/bin/true',
        args: [],
        cwd: root,
        port: null,
        stateRoot: root,
        identityFile,
      }),
    );
    const child = spawnUnderTest(
      [
        process.execPath,
        '--preload',
        path.join(import.meta.dir, 'fixtures/partial-project-run-identity.ts'),
        path.join(import.meta.dir, '../src/run/project/project-runner.ts'),
        manifest,
      ],
      { stdout: 'ignore', stderr: 'pipe' },
    );
    try {
      let bytes: string | null = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        bytes = await readFile(identityFile, 'utf8').catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
            return null;
          throw error;
        });
        if (bytes !== null) break;
        // sleeps: the reader polls the identity file while the writer truncates and rewrites it; the reads are the proof.
        await Bun.sleep(5);
      }
      expect(bytes).not.toBeNull();
      expect(bytes).not.toBe('');
      if (bytes === null) throw Error('launcher did not publish an identity');
      expect(ProjectRunProcessIdentitySchema.parse(JSON.parse(bytes)).pid).toBe(
        child.pid,
      );
      expect(await child.exited).toBe(0);
    } finally {
      await stopProcessGroup(child);
      await child.exited;
      await streamText(child.stderr);
    }
  },
);
