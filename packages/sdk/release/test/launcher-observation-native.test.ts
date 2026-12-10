import { describe, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { observeLauncher } from '../src/artifact/launcher-guardian.ts';
import { writeLauncherArtifact } from './fixtures/launcher-artifact.ts';

const sha = 'a'.repeat(40);
const tempRoot = temporaryRoots({ lifetime: 'file' });

describe('durable launcher evidence on real systemd', () => {
  testRequiring(missingFrom(needs.linux(), needs.root()))(
    'native systemd --collect failure survives removal of both unit and artifact',
    async () => {
      const artifact = await tempRoot.under('/tmp', 'stitchdevkit-release-launcher-');
      const runtime = await tempRoot('launcher-native-runtime-');
      const id = randomUUID();
      await writeLauncherArtifact(
        artifact,
        runtime,
        sha,
        'throw new Error("fixture-private-profile-value");',
      );
      const { exitCode: code, stderr } = await runProcess(
        [
          '/bin/bash',
          path.join(artifact, 'release-launcher.sh'),
          '--detach',
          '--sha',
          sha,
          '--invocation-id',
          id,
          '--plan-file',
          path.join(artifact, 'release-plan.json'),
          '--source-bundle',
          path.join(artifact, 'source.bundle'),
        ],
        process.cwd(),
        { leaves: 'the detached release run outlives the launcher' },
      );
      expect(stderr).not.toContain('fixture-private-profile-value');
      expect(code).toBe(0);
      const root = path.join(runtime, 'state/runtime/launchers', id);
      const evidence = await untilRead(
        () => observeLauncher(root, id, sha),
        (value) => value.launcher.state === 'terminal',
      );
      expect(evidence.launcher).toMatchObject({ phase: 'lock-file', exitCode: 1 });
      expect(evidence.engine).toBeNull();
      expect(await stat(artifact).catch(() => null)).toBeNull();
      await untilRead(
        async () => {
          const { exitCode: exit, stdout: out } = await runProcess(
            [
              'systemctl',
              'show',
              `stitchdevkit-release-${id}.service`,
              '-p',
              'LoadState',
              '--value',
            ],
            process.cwd(),
          );
          return { exit, out };
        },
        (value) => value.out === 'not-found',
      );
      expect((await observeLauncher(root, id, sha)).launcher).toEqual(evidence.launcher);
    },
  );
});
