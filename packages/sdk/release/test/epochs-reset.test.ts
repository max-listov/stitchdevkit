import { afterEach, describe, expect, test } from 'bun:test';
import { appendFile, open, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { executeReset, previewReset } from '../src/epochs/reset.ts';
import { EpochResetRefusal } from '../src/epochs/reset-refusal.ts';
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
    expect(preview.files.filter((file) => file.action === 'truncate')).toHaveLength(4);
    expect(preview.files.filter((file) => file.action === 'remove')).toHaveLength(3);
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
    await writeFile(f.file('web-access.log.3'), 'new rotation\n');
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
    await writeFile(f.file('web-access.log.3'), 'rotated after the preview\n');
    const error = await executeReset(f.host(), { digest: preview.digest }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(EpochResetRefusal);
    expect(error instanceof EpochResetRefusal && error.code).toBe('inventory-drift');
    expect(await readFile(f.file('api-out.log'), 'utf8')).toBe('out line\n');
    expect(await readFile(f.file('web-access.log.1'), 'utf8')).toBe('extra rotation\n');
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

  test('unproven route writers make the outcome ambiguous, never complete', async () => {
    const f = await host();
    const preview = await previewReset(f.host());
    const base = f.host();
    const outcome = await executeReset(
      {
        ...base,
        inspectWriters: async (input) => ({
          schema: 'route-log-writer-receipt/v1',
          inventorySha256: input.inventorySha256,
          capturedAt: new Date().toISOString(),
          sources: [],
          status: 'unresolved',
          reasons: ['writer-not-open:test'],
        }),
      },
      { digest: preview.digest },
    );
    expect(outcome.status).toBe('ambiguous');
    expect(
      outcome.checks.filter((check) => !check.ok).map((check) => check.subject),
    ).toEqual(['route-writers']);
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

  test('previewReset reports journal-backed systemd targets as journal-source unavailable without listing files to truncate', async () => {
    fixture = await createEpochHost();
    const f = fixture;
    const preview = await previewReset({
      ...f.host(),
      subject: {
        ...f.subject,
        systemdTargets: [
          {
            id: 'api',
            unit: 'journal-api.service',
            log: { kind: 'journal', namespace: 'devkit-0123456789abcdef01234567' },
          },
        ],
      },
    });
    expect(preview.files.filter((file) => file.origin === 'journal-api.service')).toEqual(
      [],
    );
    expect(preview.unavailable).toContainEqual({
      origin: 'journal-api.service',
      reason: 'journal-source',
    });
  });
});
