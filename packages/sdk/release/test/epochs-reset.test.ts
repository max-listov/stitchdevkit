import { afterEach, describe, expect, test } from 'bun:test';
import {
  appendFile,
  open,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { executeReset, previewReset } from '../src/epochs/reset.ts';
import { checkProcesses } from '../src/epochs/reset-checks.ts';
import type { ResetHost } from '../src/epochs/reset-host.ts';
import { EpochResetRefusal } from '../src/epochs/reset-refusal.ts';
import type { Pm2Read } from '../src/epochs/resources.ts';
import { restartOwnedLogGenerations } from '../src/node/logs/log-generation-owner.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
} from '../src/node/logs/log-generation-storage.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';
import { createEpochHost, type EpochHost } from './epochs-host-fixture.ts';

let fixture: EpochHost | null = null;
afterEach(() => {
  fixture = null;
});

async function host(): Promise<EpochHost> {
  fixture = await createEpochHost();
  return fixture;
}

describe('reset preview', () => {
  test('lists every file with its action and the project files it will not touch', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    expect(preview.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.files.filter((file) => file.action === 'truncate')).toHaveLength(6);
    expect(preview.files.filter((file) => file.action === 'remove')).toHaveLength(5);
    expect(preview.untouched).toEqual(
      expect.arrayContaining([
        f.file('backend.jsonl'),
        f.file('foreign-vhost.access.log'),
        f.file('api-out-neighbour.log'),
      ]),
    );
    expect(preview.untouched).not.toContain(f.file('api-out.log'));
    expect(preview.files.map((file) => file.path)).not.toContain(f.sharedSecurityFile);
  });

  test('the digest survives a live log growing and changes when a rotation appears', async () => {
    const f = await host();
    const before = await previewReset(f.host());
    await appendFile(f.file('api-out.log'), 'more output\n');
    expect((await previewReset(f.host())).digest).toBe(before.digest);
    await writeFile(f.file('api-out__2026-10-01.log'), 'new rotation\n');
    expect((await previewReset(f.host())).digest).not.toBe(before.digest);
  });
});

describe('reset execution', () => {
  test('truncates in place, removes rotations, leaves neighbours, and a writer keeps appending to the same inode', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    const writer = await open(f.file('api-out.log'), 'a');
    const security = await readFile(f.sharedSecurityFile, 'utf8');
    try {
      const outcome = await executeReset(f.host(), { digest: preview.digest });
      expect(outcome.status).toBe('complete');
      expect(outcome.checks.every((check) => check.ok)).toBe(true);
      for (const file of preview.files) {
        if (file.action === 'truncate') {
          const after = await stat(file.path);
          expect(after.ino).toBe(file.ino);
          expect(after.size).toBe(0);
        } else {
          await expect(stat(file.path)).rejects.toThrow('ENOENT');
        }
      }
      await writer.appendFile('after reset\n');
      expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('after reset\n');
    } finally {
      await writer.close();
    }
    expect(await readFile(f.file('backend.jsonl'), 'utf8')).toBe('{"project":"file"}\n');
    expect(await readFile(f.file('foreign-vhost.access.log'), 'utf8')).toBe(
      'other vhost\n',
    );
    expect(await readFile(f.file('api-out-neighbour.log'), 'utf8')).toBe(
      'not a rotation\n',
    );
    expect(await readFile(f.sharedSecurityFile, 'utf8')).toBe(security);
  });

  test('the node ledger of each route restarts from the truncated file and stays consistent', async () => {
    const f = await host();
    const access = f.routeLogs.find((route) => route.source.kind === 'access');
    if (!access) throw new Error('access source');
    const ledger = ownedLogStateFile(f.nodeStateRoot, access.source.sourceId);
    expect((await readOwnedLogState(ledger))?.generations).toHaveLength(2);
    const preview = await previewReset(f.host());
    await executeReset(f.host(), { digest: preview.digest });
    const state = await readOwnedLogState(ledger);
    expect(state?.generations).toHaveLength(1);
    expect(state?.generations[0]?.file).toBe(access.source.file);
    expect(state?.retiredBefore).not.toBeNull();
  });

  test('refuses on drift, before touching a byte', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    await writeFile(f.file('api-error__2026-10-01.log'), 'rotated after the preview\n');
    const error = await executeReset(f.host(), { digest: preview.digest }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(EpochResetRefusal);
    expect(error instanceof EpochResetRefusal && error.code).toBe('inventory-drift');
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('out line\n');
    expect(await readFile(f.file('api-out__2026-09-30.log'), 'utf8')).toBe('old out\n');
  });

  test('refuses while a release holds .deploy.lock', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    await withKernelFileLock(path.join(f.runtimeRoot, '.deploy.lock'), async () => {
      const error = await executeReset(f.host(), { digest: preview.digest }).catch(
        (caught: unknown) => caught,
      );
      expect(error instanceof EpochResetRefusal && error.code).toBe('deploy-lock-held');
    });
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('out line\n');
    expect((await executeReset(f.host(), { digest: preview.digest })).status).toBe(
      'complete',
    );
  });

  test('refuses while any declared file is blocked, and shows it in the preview', async () => {
    const f = await host();
    await symlink(f.file('backend.jsonl'), f.file('linked.log'));
    f.extraLogs.push({ id: 'linked', kind: 'app', path: f.file('linked.log') });
    const preview = await previewReset(f.host());
    expect(preview.blocked).toEqual([
      { path: f.file('linked.log'), origin: 'linked', reason: 'is-symlink' },
    ]);
    const error = await executeReset(f.host(), { digest: preview.digest }).catch(
      (caught: unknown) => caught,
    );
    expect(error instanceof EpochResetRefusal && error.code).toBe('blocked-files');
    expect(await readFile(f.file('backend.jsonl'), 'utf8')).toBe('{"project":"file"}\n');
  });

  test('a file replaced after the inventory fails its operation: partial, the rest not attempted', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    const base = f.host();
    let reads = 0;
    const swapping = {
      ...base,
      readPm2: async () => {
        reads += 1;
        if (reads === 2) {
          await writeFile(f.file('swap.tmp'), 'replacement\n');
          await rename(f.file('swap.tmp'), f.file('api-combined.log'));
        }
        return base.readPm2();
      },
    };
    const outcome = await executeReset(swapping, { digest: preview.digest });
    expect(outcome.status).toBe('partial');
    const failed = outcome.files.find((file) => file.done === 'failed');
    expect(failed?.path).toBe(f.file('api-combined.log'));
    expect(outcome.files.some((file) => file.done === 'not-attempted')).toBe(true);
    expect(await readFile(f.file('api-combined.log'), 'utf8')).toBe('replacement\n');
  });

  test('a restarted process or unproven writers make the outcome ambiguous, never complete', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    const base = f.host();
    const outcome = await executeReset(
      {
        ...base,
        inspectWriters: async (input) => {
          f.pm2.restarts += 1;
          return {
            schema: 'route-log-writer-receipt/v1',
            inventorySha256: input.inventorySha256,
            capturedAt: new Date().toISOString(),
            sources: [],
            status: 'unresolved',
            reasons: ['writer-not-open:test'],
          };
        },
      },
      { digest: preview.digest },
    );
    expect(outcome.status).toBe('ambiguous');
    expect(
      outcome.checks
        .filter((check) => !check.ok)
        .map((check) => check.subject)
        .sort(),
    ).toEqual(['pm2:sample-api', 'route-writers']);
  }, 10_000);

  test('the ledger restart refuses a source that is not a preserve-inode project source', async () => {
    const f = await host();
    const access = f.routeLogs.find((route) => route.source.kind === 'access');
    if (!access) throw new Error('access source');
    await expect(
      restartOwnedLogGenerations({
        stateRoot: f.nodeStateRoot,
        configDigest: 'a'.repeat(64),
        source: {
          ...access.source,
          scope: 'shared-security',
          kind: 'security',
          resetCapability: 'forbidden',
        },
      }),
    ).rejects.toThrow('shared security');
  });

  test('a post-check that itself fails after files were emptied is an ambiguous outcome, never an error', async () => {
    const f = await host();
    const base = f.host();
    const preview = await previewReset(base);
    const outcome = await executeReset(
      {
        ...base,
        inspectWriters: async () => {
          throw new Error('writer inspection crashed', {
            cause: new Error('socket closed'),
          });
        },
      },
      { digest: preview.digest },
    );
    expect(outcome.status).toBe('ambiguous');
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('');
    expect(outcome.files.filter((file) => file.done === 'truncated')).not.toHaveLength(0);
    expect(outcome.checks).toContainEqual({
      subject: 'post-checks',
      ok: false,
      detail: 'writer inspection crashed <- socket closed',
    });
  });
});

const PM2_DOWN: Pm2Read = { status: 'unavailable', reason: 'daemon-unreachable' };

/** The identity of every file a preview lists: what a refused reset must leave exactly as it was. */
async function fileStates(paths: readonly string[]): Promise<string[]> {
  return Promise.all(
    paths.map(async (file) => {
      const info = await stat(file);
      return `${file} ${info.ino} ${info.size}`;
    }),
  );
}

async function refusalOf(attempt: Promise<unknown>): Promise<EpochResetRefusal> {
  const error = await attempt.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (!(error instanceof EpochResetRefusal))
    throw new Error('the reset was not refused', { cause: error });
  return error;
}

describe('a reset needs proof about the processes before it changes a file', () => {
  test('PM2 unreachable before the reset refuses it and no file changes', async () => {
    const f = await host();
    const blind: ResetHost = { ...f.host(), readPm2: async () => PM2_DOWN };
    const preview = await previewReset(blind);
    expect(preview.unavailable.map((entry) => entry.reason)).toContain(
      'pm2-daemon-unreachable',
    );
    const paths = preview.files.map((file) => file.path);
    const before = await fileStates(paths);
    const refusal = await refusalOf(executeReset(blind, { digest: preview.digest }));
    expect(refusal.code).toBe('pm2-unavailable');
    expect(refusal.message).toContain('sample-api');
    expect(refusal.message).toContain('daemon-unreachable');
    expect(await fileStates(paths)).toEqual(before);
  });

  test('a target missing from the PM2 answer refuses it by name and no file changes', async () => {
    const f = await host();
    const without: ResetHost = {
      ...f.host(),
      readPm2: async () => ({ status: 'ok', rejectedNames: [], processes: [] }),
    };
    const preview = await previewReset(without);
    const paths = preview.files.map((file) => file.path);
    const before = await fileStates(paths);
    const refusal = await refusalOf(executeReset(without, { digest: preview.digest }));
    expect(refusal.code).toBe('pm2-target-missing');
    expect(refusal.message).toContain('sample-api');
    expect(await fileStates(paths)).toEqual(before);
  });

  test('PM2 lost after the files were emptied is ambiguous and names the process check', async () => {
    const f = await host();
    const live = f.host();
    const preview = await previewReset(live);
    const losesPm2: ResetHost = {
      ...live,
      readPm2: async () =>
        (await stat(f.file('api-out.log'))).size === 0 ? PM2_DOWN : live.readPm2(),
    };
    const outcome = await executeReset(losesPm2, { digest: preview.digest });
    expect(outcome.status).toBe('ambiguous');
    expect(outcome.checks).toContainEqual({
      subject: 'pm2:sample-api',
      ok: false,
      detail: 'pm2-daemon-unreachable',
    });
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('');
  });

  test('a process replaced under the same restart count is not the process that was there', async () => {
    const f = await host();
    const live = f.host();
    const preview = await previewReset(live);
    const replaced: ResetHost = {
      ...live,
      readPm2: async () => {
        if ((await stat(f.file('api-out.log'))).size === 0) f.pm2.uptime += 60_000;
        return live.readPm2();
      },
    };
    const outcome = await executeReset(replaced, { digest: preview.digest });
    expect(outcome.status).toBe('ambiguous');
    const check = outcome.checks.find((entry) => entry.subject === 'pm2:sample-api');
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain('pm_uptime');
  });

  test('a target with no recorded baseline fails its check instead of leaving the list', async () => {
    const f = await host();
    const checks = await checkProcesses(f.host(), {
      files: [],
      results: [],
      processesBefore: new Map(),
    });
    expect(checks).toEqual([
      { subject: 'pm2:sample-api', ok: false, detail: 'pm2-baseline-missing' },
    ]);
  });

  test('control: a proven reset has one passing check per target and keeps every inode', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    const truncated = preview.files.filter((file) => file.action === 'truncate');
    const outcome = await executeReset(f.host(), { digest: preview.digest });
    expect(outcome.status).toBe('complete');
    expect(outcome.checks.filter((check) => check.subject.startsWith('pm2:'))).toEqual([
      { subject: 'pm2:sample-api', ok: true },
    ]);
    for (const file of truncated) expect((await stat(file.path)).ino).toBe(file.ino);
    expect(await readFile(f.file('backend.jsonl'), 'utf8')).toBe('{"project":"file"}\n');
  });
});
