import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { ResidentNodeReadRequestSchema } from '../src/node/resident/node-read-request.ts';
import { NodeUpdateRefusal } from '../src/node/update/refusal.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import {
  proveInstalledResident,
  RESIDENT_PROOF_WINDOW_MS,
} from '../src/node/update/verification.ts';
import { proveCatalogReader } from '../src/read-only/catalog-reader-compatibility.ts';
import { describeRunWorkloadFailure } from '../src/run/workload/errors.ts';
import { nodeUpdateTest } from './fixtures/node-update-native-gate.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

const tempRoot = temporaryRoots();

async function refusalOf(proof: Promise<void>): Promise<NodeUpdateRefusal> {
  const outcome = await proof.then(
    () => 'proved',
    (error: unknown) => error,
  );
  if (!(outcome instanceof NodeUpdateRefusal))
    throw new Error(`expected a refusal, got ${String(outcome)}`);
  return outcome;
}

/** A reader that answers the capability request as this process. */
async function answeringReader() {
  const socketPath = path.join(await tempRoot('resident-proof-'), 'reader.sock');
  const server = createServer((socket) =>
    socket.once('data', (chunk) => {
      const request = ResidentNodeReadRequestSchema.parse(JSON.parse(chunk.toString()));
      socket.end(
        `${JSON.stringify({
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'ok',
          operation: 'catalog-reader-capability',
          result: { candidateSha256: null, pid: process.pid },
        })}\n`,
      );
    }),
  );
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('the resident a self-verification asks', () => {
  test('is named when nothing answers on its socket', async () => {
    const socketPath = path.join(await tempRoot('resident-proof-'), 'reader.sock');

    const clock = { ms: 0, asked: 0 };
    const refusal = await refusalOf(
      proveInstalledResident({
        paths: { platform: 'linux', residentReadSocket: socketPath },
        expectedExecutable: process.execPath,
        prove: (socket, pid) => {
          clock.asked += 1;
          return proveCatalogReader(socket, pid);
        },
        now: () => clock.ms,
        sleep: async (ms) => {
          clock.ms += ms;
        },
      }),
    );

    /* Asked through the whole window, a second apart, before it is called silent. */
    expect(clock).toEqual({ ms: RESIDENT_PROOF_WINDOW_MS - 1_000, asked: 30 });
    /* What a result carries in place of `node update failed during self-verification`. */
    expect(refusal.externalDetail()).toBe('node-update-resident-reader-unproved');
    expect(describeRunWorkloadFailure(refusal)).toContain('catalog-reader-unavailable');
  });

  test('is named when it answers as another process than the one expected', async () => {
    const reader = await answeringReader();
    try {
      const refusal = await refusalOf(
        proveInstalledResident({
          paths: { platform: 'linux', residentReadSocket: reader.socketPath },
          expectedExecutable: process.execPath,
          residentPid: process.pid + 1,
          windowMs: 0,
        }),
      );

      expect(refusal.externalDetail()).toBe('node-update-resident-reader-unproved');
      expect(describeRunWorkloadFailure(refusal)).toContain(
        'catalog-reader-incompatible',
      );
    } finally {
      await reader.close();
    }
  });

  test('that answers late on a busy node is waited for, not called silent', async () => {
    const reader = await answeringReader();
    const clock = { ms: 0 };
    try {
      await proveInstalledResident({
        paths: { platform: 'linux', residentReadSocket: reader.socketPath },
        expectedExecutable: await realpath(process.execPath),
        prove: async (socket, pid) => {
          if (clock.ms < 7_000) throw new Error('catalog-reader-unavailable: busy');
          return proveCatalogReader(socket, pid);
        },
        now: () => clock.ms,
        sleep: async (ms) => {
          clock.ms += ms;
        },
      });
      expect(clock.ms).toBe(7_000);
    } finally {
      await reader.close();
    }
  });

  test('is named when the service manager cannot be asked about its job', async () => {
    const reader = await answeringReader();
    try {
      const refusal = await refusalOf(
        proveInstalledResident({
          paths: { platform: 'darwin', residentReadSocket: reader.socketPath },
          expectedExecutable: process.execPath,
          uid: 501,
          readOwner: async () => {
            throw new Error('runtime-owner-launchd-read-failed');
          },
        }),
      );

      expect(refusal.externalDetail()).toBe('node-update-resident-owner-unavailable');
      expect(describeRunWorkloadFailure(refusal)).toContain(
        'runtime-owner-launchd-read-failed',
      );
    } finally {
      await reader.close();
    }
  });

  test('passes when the reader answers and the manager runs it from the installed generation', async () => {
    const reader = await answeringReader();
    try {
      await proveInstalledResident({
        paths: { platform: 'darwin', residentReadSocket: reader.socketPath },
        expectedExecutable: process.execPath,
        uid: 501,
        readOwner: async () => ({
          state: 'running',
          pid: process.pid,
          program: process.execPath,
          arguments: [process.execPath],
        }),
      });
    } finally {
      await reader.close();
    }
  });

  test('passes on Darwin when launchd runs the signed bundle launcher whose child serves the socket', async () => {
    const reader = await answeringReader();
    const launcherPath =
      '/Users/example-user/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher';
    const launcherPid = process.pid + 500;
    try {
      await proveInstalledResident({
        paths: { platform: 'darwin', residentReadSocket: reader.socketPath },
        expectedExecutable: await realpath(process.execPath),
        residentPid: launcherPid,
        uid: 501,
        readOwner: async () => ({
          state: 'running',
          pid: launcherPid,
          program: launcherPath,
          arguments: [launcherPath, process.execPath],
        }),
        readParentPid: async (pid) => (pid === process.pid ? launcherPid : null),
      });

      /* Negative control: socket served by a process whose parent is not the launchd launcher. */
      const wrongParent = await refusalOf(
        proveInstalledResident({
          paths: { platform: 'darwin', residentReadSocket: reader.socketPath },
          expectedExecutable: await realpath(process.execPath),
          residentPid: launcherPid,
          uid: 501,
          readOwner: async () => ({
            state: 'running',
            pid: launcherPid,
            program: launcherPath,
            arguments: [launcherPath, process.execPath],
          }),
          readParentPid: async () => 1,
        }),
      );
      expect(wrongParent.externalDetail()).toBe(
        'node-update-resident-generation-mismatch',
      );
    } finally {
      await reader.close();
    }
  });
});

nodeUpdateTest(
  'a node whose resident does not answer installs its release again, and one that answers does not',
  async () => {
    const node = await configured();
    let installs = 0;
    let residentAnswers = true;
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: async (verification: Parameters<typeof verified>[0]) => {
        if (!residentAnswers)
          throw new NodeUpdateRefusal('resident-reader-unproved', {
            cause: new Error('catalog-reader-unavailable: silent'),
          });
        return verified(verification);
      },
      apply: async ({ version }: { version: string }) => {
        installs += 1;
        /* The installer starts the resident afresh; this one answers once it has. */
        residentAnswers = true;
        await mkdir(path.join(node.libraryRoot, version), { recursive: true });
        await rm(path.join(node.libraryRoot, 'current'), { force: true });
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'installed' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    expect((await runNodeUpdate(input)).status).toBe('updated');
    /* The control: the resident answers, so the node is current and installs nothing. */
    expect((await runNodeUpdate(input)).status).toBe('current');
    expect(installs).toBe(1);

    residentAnswers = false;
    /* A check changes nothing: it names what the installed generation failed. */
    const preview = await runNodeUpdate({ ...input, request: { mode: 'check' } });
    expect(preview.status).toBe('failed');
    expect(preview.stage).toBe('self-verification');
    expect(preview.detail).toBe('node-update-resident-reader-unproved');
    expect(installs).toBe(1);

    const repaired = await runNodeUpdate(input);
    expect(repaired.status).toBe('updated');
    expect(repaired.detail).toContain('is installed again: its resident did not answer');
    expect(repaired.selfVerification).toBe('verified');
    expect(installs).toBe(2);
  },
);

nodeUpdateTest(
  'a self-verification that fails for another reason does not install the release again',
  async () => {
    const node = await configured();
    let installs = 0;
    let failing = false;
    const input = {
      request: { mode: 'apply' },
      targetRoot: node.targetRoot,
      verify: async (verification: Parameters<typeof verified>[0]) => {
        if (failing) throw new NodeUpdateRefusal('candidate-version-mismatch');
        return verified(verification);
      },
      apply: async ({ version }: { version: string }) => {
        installs += 1;
        await mkdir(path.join(node.libraryRoot, version), { recursive: true });
        await rm(path.join(node.libraryRoot, 'current'), { force: true });
        await symlink(
          path.join(node.libraryRoot, version),
          path.join(node.libraryRoot, 'current'),
        );
        return { ok: true, detail: 'installed' };
      },
    } satisfies Parameters<typeof runNodeUpdate>[0];
    await runNodeUpdate(input);
    failing = true;
    const failed = await runNodeUpdate(input);
    expect(failed.status).toBe('failed');
    expect(failed.detail).toBe('node-update-candidate-version-mismatch');
    expect(installs).toBe(1);
  },
);
