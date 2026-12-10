import { describe, expect } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import {
  NodeUpdateResultSchema,
  nodeUpdateExitCode,
} from '../src/node/update/contract.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

describe('one node update owner (privileged apply)', () => {
  nodeUpdateTest(
    'updated and current runs each verify once; current does not run the installer again',
    async () => {
      const node = await configured();
      let installs = 0;
      let verifications = 0;
      const input = {
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        verify: async (verification) => {
          verifications += 1;
          return verified(verification);
        },
        apply: async ({ version }: { version: string }) => {
          installs += 1;
          await mkdir(path.join(node.libraryRoot, version), { recursive: true });
          await rm(path.join(node.libraryRoot, 'current'));
          await symlink(
            path.join(node.libraryRoot, version),
            path.join(node.libraryRoot, 'current'),
          );
          return { ok: true, detail: 'installed' };
        },
      } satisfies Parameters<typeof runNodeUpdate>[0];
      const first = await runNodeUpdate(input);
      expect(first.status).toBe('updated');
      expect(first.selfVerification).toBe('verified');
      expect(first.observedVersion).toBe('2.0.0');
      expect(verifications).toBe(1);
      const second = await runNodeUpdate(input);
      expect(second.status).toBe('current');
      expect(second.selfVerification).toBe('verified');
      expect(second.proof?.version).toBe('2.0.0');
      expect(verifications).toBe(2);
      expect(installs).toBe(1);
      const receipt = NodeUpdateResultSchema.parse(
        JSON.parse(await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8')),
      );
      expect(receipt.operationId).toBe(second.operationId);
    },
  );

  nodeUpdateTest(
    'a hold during delivery refuses before replica publication or installation',
    async () => {
      const node = await configured();
      let installs = 0;
      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        verify: verified,
        onEvent: (event) => {
          if (event.stage === 'delivery' && event.state === 'completed')
            writeFileSync(
              path.join(node.stateRoot, 'surface-hold.json'),
              JSON.stringify({
                schema: 'node-surface-hold/v1',
                reason: 'operator hold',
                version: '1.0.0',
                heldAt: '2026-10-02T00:00:00Z',
              }),
            );
        },
        apply: async () => {
          installs += 1;
          return { ok: false, detail: 'must not run' };
        },
      });
      expect(result.status).toBe('held');
      expect(installs).toBe(0);
    },
  );

  nodeUpdateTest(
    'controlled cancellation before delivery changes no active state',
    async () => {
      const node = await configured();
      const controller = new AbortController();
      const result = await runNodeUpdate({
        request: { mode: 'apply' },
        targetRoot: node.targetRoot,
        signal: controller.signal,
        onEvent: (event) => {
          if (event.stage === 'delivery' && event.state === 'started') controller.abort();
        },
      });
      expect(result.status).toBe('cancelled');
      expect(nodeUpdateExitCode(result)).toBe(130);
      expect(
        await Bun.file(path.join(node.root, 'replica/channels/stable.json')).exists(),
      ).toBe(false);
    },
  );

  /* launchd discards a scheduled run's output: the failure file is its one record, so it says when and where. */
  nodeUpdateTest(
    'a failed apply files its time, stage and versions with its cause, beside the one before it',
    async () => {
      const node = await configured('2.0.0');
      const before = Date.now();
      const reported: unknown[] = [];
      const failing = (code: 'candidate-version-mismatch' | 'candidate-plane-mismatch') =>
        runNodeUpdate({
          request: { mode: 'apply' },
          targetRoot: node.targetRoot,
          onError: (error) => reported.push(error),
          verify: async () => {
            throw new NodeUpdateRefusal(code);
          },
        });
      const first = await failing('candidate-version-mismatch');
      const second = await failing('candidate-plane-mismatch');
      expect([first.status, second.status]).toEqual(['failed', 'failed']);
      /* Only the refusals themselves are reported: the record of each was written. */
      expect(reported.map(String)).toEqual([
        String(new NodeUpdateRefusal('candidate-version-mismatch')),
        String(new NodeUpdateRefusal('candidate-plane-mismatch')),
      ]);
      const directory = path.join(
        hostAppsPlatformPaths({ targetRoot: node.targetRoot }).stateRoot,
        NODE_UPDATE_FAILURES_DIRECTORY,
      );
      const names = (await readdir(directory)).sort();
      expect(names).toHaveLength(2);
      const filed = await Promise.all(
        names.map((name) => readFile(path.join(directory, name), 'utf8')),
      );
      for (const [index, result] of [first, second].entries()) {
        const [opening = '', ...cause] = (filed[index] ?? '').split('\n');
        const [at = '', ...fields] = opening.split(' ');
        expect(Date.parse(at)).toBeGreaterThanOrEqual(before - 1_000);
        /* The stage the run failed in and the operation, the same ones its result names. */
        expect(fields).toEqual([
          `stage=${result.stage}`,
          `operation=${result.operationId}`,
          `from=${result.fromVersion ?? 'none'}`,
          `target=${result.target?.version ?? 'none'}`,
        ]);
        expect(names[index]).toEndWith(
          `.${result.stage}.${result.operationId.slice(0, 8)}.log`,
        );
        expect(result.stage).not.toBe('preflight');
        expect(cause.join('\n')).toContain(
          index === 0 ? 'candidate-version-mismatch' : 'candidate-plane-mismatch',
        );
      }
    },
  );
});
