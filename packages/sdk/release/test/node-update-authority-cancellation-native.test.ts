import { expect } from 'bun:test';
import { mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { nodeUpdateExitCode } from '../src/node/update/contract.ts';
import { NodeUpdateInstallFailed } from '../src/node/update/install-terminal.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

nodeUpdateTest(
  'cancellation after the installer switch preserves its terminal success or proof failure',
  async () => {
    for (const terminal of ['verified', 'failed']) {
      const node = await configured();
      const controller = new AbortController();
      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        signal: controller.signal,
        verify: async (input) => {
          expect(input.signal?.aborted ?? false).toBe(false);
          return verified(input);
        },
        apply: async (input) => {
          input.onStage?.('install', 'started');
          controller.abort(new Error('fixture critical cancellation'));
          if (terminal === 'failed')
            throw new NodeUpdateInstallFailed(
              'failed',
              new Error('fixture rolled-back proof failure'),
            );
          await mkdir(path.join(node.libraryRoot, input.version), { recursive: true });
          await rm(path.join(node.libraryRoot, 'current'));
          await symlink(
            path.join(node.libraryRoot, input.version),
            path.join(node.libraryRoot, 'current'),
          );
          return { ok: true, detail: 'fixture installer terminal verified' };
        },
      });
      expect(result).toMatchObject(
        terminal === 'verified'
          ? { status: 'updated', selfVerification: 'verified', observedVersion: '2.0.0' }
          : { status: 'failed', selfVerification: 'failed', observedVersion: '1.0.0' },
      );
      expect(nodeUpdateExitCode(result)).toBe(terminal === 'verified' ? 0 : 1);
    }
  },
);
