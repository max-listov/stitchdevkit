import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmod,
  link,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { activeBaselineFile } from '../src/epochs/baseline-store.ts';
import {
  type ExtraLogDeclaration,
  ExtraLogDeclarationSchema,
} from '../src/epochs/declaration-contract.ts';
import { neverTouchReason } from '../src/epochs/log-file-safety.ts';
import { collectLogInventory } from '../src/epochs/log-files.ts';
import { executeReset, previewReset } from '../src/epochs/reset.ts';
import { EpochResetRefusal } from '../src/epochs/reset-refusal.ts';
import { windowSources } from '../src/epochs/window-sources.ts';
import { createEpochHost, type EpochHost } from './epochs-host-fixture.ts';

let fixture: EpochHost | null = null;
afterEach(() => {
  fixture = null;
});

async function inventory(extraLogs?: ExtraLogDeclaration[]) {
  fixture = fixture ?? (await createEpochHost());
  return collectLogInventory({ ...fixture.host(), ...(extraLogs ? { extraLogs } : {}) });
}

const entry = (found: Awaited<ReturnType<typeof inventory>>, file: string) =>
  found.files.find((candidate) => candidate.path === file);

describe("one inventory of a project's log files", () => {
  test('lists systemd files, route generations and extra logs with kind and action', async () => {
    const found = await inventory();
    const f = fixture;
    if (!f) throw new Error('fixture');
    const summary = found.files.map((file) => [
      path.relative(f.root, file.path),
      file.kind,
      file.action,
    ]);
    expect(summary).toEqual(
      expect.arrayContaining([
        ['srv/sample-app/state/logs/api-out.log', 'systemd-file', 'truncate'],
        ['srv/sample-app/state/logs/web-access.log', 'extra-nginx-access', 'truncate'],
        ['srv/sample-app/state/logs/web-access.log.1', 'extra-rotation', 'remove'],
        ['srv/sample-app/state/logs/web-access.log.2', 'extra-rotation', 'remove'],
      ]),
    );
    const routeKinds = found.files
      .filter((file) => file.kind.startsWith('route-'))
      .map((file) => `${file.kind}:${file.action}`);
    expect(routeKinds.sort()).toEqual([
      'route-access:truncate',
      'route-error:truncate',
      'route-rotation:remove',
    ]);
    for (const file of found.files) {
      expect(file.ino).toBeGreaterThan(0);
      expect(file.mode).toBe(0o640);
    }
    expect(found.blocked).toEqual([]);
  });

  test('neighbours are not listed: a name that only resembles a rotation, another vhost, project files', async () => {
    const found = await inventory();
    const f = fixture;
    if (!f) throw new Error('fixture');
    for (const neighbour of [
      'api-out-neighbour.log',
      'foreign-vhost.access.log',
      'backend.jsonl',
    ])
      expect(entry(found, f.file(neighbour))).toBeUndefined();
    expect(entry(found, f.sharedSecurityFile)).toBeUndefined();
  });

  test('a journal-logging systemd target enters inventory.journals and an undeclared target stays unavailable', async () => {
    fixture = await createEpochHost();
    const found = await collectLogInventory({
      ...fixture.host(),
      subject: {
        ...fixture.subject,
        systemdTargets: [
          {
            id: 'journal-api',
            unit: 'journal-api.service',
            log: { kind: 'journal', namespace: 'devkit-a1b2c3d4e5f6a1b2c3d4e5f6' },
          },
          {
            id: 'default-journal-worker',
            unit: 'default-journal-worker.service',
            log: { kind: 'journal', namespace: null },
          },
          { id: 'undeclared', unit: 'undeclared.service', log: null },
        ],
      },
    });
    expect(found.journals).toEqual([
      {
        origin: 'default-journal-worker.service',
        unit: 'default-journal-worker.service',
        namespace: null,
      },
      {
        origin: 'journal-api.service',
        unit: 'journal-api.service',
        namespace: 'devkit-a1b2c3d4e5f6a1b2c3d4e5f6',
      },
    ]);
    expect(found.unavailable).toEqual([
      { origin: 'undeclared.service', reason: 'log-source-undeclared' },
    ]);
    const sources = windowSources(found);
    expect(sources.find((s) => s.id === 'journal-api.service')).toEqual({
      id: 'journal-api.service',
      kind: 'app',
      files: [],
      journal: {
        unit: 'journal-api.service',
        namespace: 'devkit-a1b2c3d4e5f6a1b2c3d4e5f6',
      },
      unlisted: [],
    });
    expect(sources.find((s) => s.id === 'undeclared.service')).toEqual({
      id: 'undeclared.service',
      kind: 'app',
      files: [],
      unlisted: ['log-source-undeclared'],
    });
  });

  test('mixing journal and file storage under the same origin is refused', async () => {
    fixture = await createEpochHost();
    await expect(
      collectLogInventory({
        ...fixture.host(),
        subject: {
          ...fixture.subject,
          systemdTargets: [
            {
              id: 'api',
              unit: 'shared-origin',
              log: { kind: 'journal', namespace: 'devkit-0123456789abcdef01234567' },
            },
          ],
        },
        extraLogs: [
          { id: 'shared-origin', kind: 'app', path: fixture.file('backend.jsonl') },
        ],
      }),
    ).rejects.toThrow('epoch-source-storage-conflict');
  });

  test('a route without an initialised ledger is unavailable, not empty', async () => {
    fixture = await createEpochHost();
    const found = await collectLogInventory({
      ...fixture.host(),
      routeLogs: fixture.routeLogs.map((route) => ({
        ...route,
        stateRoot: path.join(fixture?.root ?? '', 'elsewhere'),
      })),
    });
    expect(found.unavailable.map((source) => source.reason)).toContain(
      'route-ledger-uninitialized',
    );
  });

  test('a replaced route file no longer matches its ledger and blocks', async () => {
    fixture = await createEpochHost();
    const access = fixture.routeLogs.find((route) => route.source.kind === 'access');
    if (!access) throw new Error('access source');
    await Bun.write(`${access.source.file}.replacement`, 'x');
    await rename(`${access.source.file}.replacement`, access.source.file);
    const found = await collectLogInventory(fixture.host());
    expect(found.blocked).toContainEqual({
      path: access.source.file,
      origin: 'web:access',
      reason: 'ledger-drift',
    });
  });
});

describe('refusals', () => {
  test('a symlinked log, a hard-linked log and a symlinked parent are blocked by reason', async () => {
    fixture = await createEpochHost();
    const f = fixture;
    await symlink(f.file('backend.jsonl'), f.file('linked.log'));
    await writeFile(f.file('twin-a.log'), 'x');
    await link(f.file('twin-a.log'), f.file('twin-b.log'));
    await mkdir(path.join(f.root, 'real'), { recursive: true });
    await writeFile(path.join(f.root, 'real', 'a.log'), 'x');
    await symlink(path.join(f.root, 'real'), f.file('dir-link'));
    const found = await inventory([
      { id: 'symlink', kind: 'app', path: f.file('linked.log') },
      { id: 'hardlink', kind: 'app', path: f.file('twin-b.log') },
      { id: 'parent', kind: 'app', path: f.file('dir-link', 'a.log') },
    ]);
    expect(found.blocked.map((entry) => [entry.origin, entry.reason])).toEqual([
      ['symlink', 'is-symlink'],
      ['hardlink', 'hardlinked'],
      ['parent', 'parent-is-symlink'],
    ]);
    expect(found.files.map((file) => file.origin)).not.toContain('symlink');
  });

  test('relative, non-normalised and out-of-root extra paths are refused', async () => {
    const found = await inventory([
      { id: 'relative', kind: 'app', path: 'logs/app.log' },
      { id: 'dotted', kind: 'app', path: '/srv/x/../etc/app.log' },
      { id: 'outside', kind: 'app', path: '/etc/passwd' },
      { id: 'sibling-root', kind: 'nginx-error', path: '/var/log/nginx-extra/error.log' },
    ]);
    expect(found.blocked.map((entry) => [entry.origin, entry.reason])).toEqual([
      ['relative', 'path-not-canonical'],
      ['dotted', 'path-not-canonical'],
      ['outside', 'outside-allowed-roots'],
      ['sibling-root', 'outside-allowed-roots'],
    ]);
  });

  test('the never-touch list wins even inside an allowed root', async () => {
    fixture = await createEpochHost();
    const found = await inventory([
      { id: 'shared', kind: 'nginx-access', path: '/var/log/nginx/access.log' },
      { id: 'shared-error', kind: 'nginx-error', path: '/var/log/nginx/error.log.1' },
    ]);
    expect(found.blocked.map((entry) => [entry.origin, entry.reason])).toEqual([
      ['shared', 'never-touch'],
      ['shared-error', 'never-touch'],
    ]);
  });

  test('a file the node protects is never listed, even when a declaration names it under an allowed root', async () => {
    fixture = await createEpochHost();
    const found = await collectLogInventory({
      ...fixture.host(),
      protectedPaths: [fixture.sharedSecurityFile, fixture.file('backend.jsonl')],
      extraLogs: [
        { id: 'security', kind: 'nginx-access', path: fixture.sharedSecurityFile },
        { id: 'protected', kind: 'app', path: fixture.file('backend.jsonl') },
      ],
    });
    expect(entry(found, fixture.sharedSecurityFile)).toBeUndefined();
    expect(entry(found, fixture.file('backend.jsonl'))).toBeUndefined();
    expect(found.blocked.map((blocked) => [blocked.origin, blocked.reason])).toEqual([
      ['security', 'never-touch'],
      ['protected', 'never-touch'],
    ]);
  });

  test('journald, auth, ufw, postgres, shared nginx logs and configured host prefixes are never touch', () => {
    const none = new Set<string>();
    for (const file of [
      '/var/log/journal/abc/system.journal',
      '/run/log/journal/abc/system.journal',
      '/var/log/auth.log',
      '/var/log/auth.log.1',
      '/var/log/ufw.log',
      '/var/log/audit/audit.log',
      '/var/log/fail2ban.log',
      '/var/log/mail.log',
      '/var/log/postgresql/postgresql-16-main.log',
      '/var/log/nginx/access.log',
      '/var/log/nginx/error.log.2.gz',
    ])
      expect(neverTouchReason(file, none)).not.toBeNull();
    expect(
      neverTouchReason('/var/log/telemetry-agent.log', none, [
        '/var/log/telemetry-agent',
      ]),
    ).toBe('host-service-log');
    expect(
      neverTouchReason('/var/log/telemetry-agent/events.jsonl', none, [
        '/var/log/telemetry-agent',
      ]),
    ).toBe('host-service-log');
    for (const file of [
      '/var/log/nginx/shop.example.access.log',
      '/srv/app/state/logs/api-out.log',
      '/var/log/telemetry-agent.log',
    ])
      expect(neverTouchReason(file, none)).toBeNull();
  });
});

describe('every file a reset can change lies in an allowed root', () => {
  test('a file outside the deployment is blocked, previewed as blocked and never truncated', async () => {
    fixture = await createEpochHost();
    const outside = path.join(fixture.root, 'outside-secret.txt');
    await writeFile(outside, 'keep me');
    const extraLogs: ExtraLogDeclaration[] = [
      { id: 'escape', kind: 'app', path: outside },
    ];
    const host = {
      ...fixture.host(),
      extraLogs,
    };
    const found = await collectLogInventory(host);
    expect(found.blocked).toContainEqual({
      path: outside,
      origin: 'escape',
      reason: 'outside-allowed-roots',
    });
    expect(entry(found, outside)).toBeUndefined();
    const preview = await previewReset(host);
    expect(preview.blocked.map((blocked) => blocked.path)).toContain(outside);
    const refusal = await executeReset(host, { digest: preview.digest }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(EpochResetRefusal);
    expect(await readFile(outside, 'utf8')).toBe('keep me');
  });

  test('an extra log cannot name the epoch baseline or anything under the epoch store', async () => {
    fixture = await createEpochHost();
    const baseline = activeBaselineFile(fixture.runtimeRoot);
    await mkdir(path.dirname(baseline), { recursive: true });
    await writeFile(baseline, '{}');
    const found = await inventory([
      { id: 'baseline', kind: 'app', path: baseline, rotations: true },
      { id: 'lock', kind: 'app', path: path.join(path.dirname(baseline), '.lock') },
    ]);
    expect(found.blocked.map((blocked) => [blocked.origin, blocked.reason])).toEqual([
      ['baseline', 'never-touch'],
      ['lock', 'never-touch'],
    ]);
    expect(found.files.map((file) => file.origin)).not.toContain('baseline');
  });

  test('an nginx extra under the shared directory must carry one of the project domains in its name', async () => {
    const found = await inventory([
      {
        id: 'other-vhost',
        kind: 'nginx-access',
        path: '/var/log/nginx/other.test.access.log',
      },
      {
        id: 'glued',
        kind: 'nginx-error',
        path: '/var/log/nginx/mysample.test.error.log',
      },
      { id: 'own', kind: 'nginx-access', path: '/var/log/nginx/sample.test.access.log' },
      { id: 'app-there', kind: 'app', path: '/var/log/nginx/sample.test.app.log' },
    ]);
    expect(found.blocked.map((blocked) => [blocked.origin, blocked.reason])).toEqual([
      ['other-vhost', 'foreign-vhost-log'],
      ['glued', 'foreign-vhost-log'],
      ['app-there', 'outside-allowed-roots'],
    ]);
  });

  test('route generations must lie beside their route log: a ledger entry elsewhere is not listed', async () => {
    fixture = await createEpochHost();
    const f = fixture;
    const access = f.routeLogs.find((route) => route.source.kind === 'access');
    if (!access) throw new Error('access source');
    const found = await collectLogInventory({
      ...f.host(),
      routeLogs: [
        {
          ...access,
          source: {
            ...access.source,
            file: path.join(f.root, 'elsewhere', 'access.log'),
          },
        },
      ],
    });
    expect(found.files.some((file) => file.kind.startsWith('route-'))).toBe(false);
  });
});

describe('a per-commit extra log', () => {
  const generation = async (name: string, content: string) => {
    if (!fixture) throw new Error('fixture');
    const file = path.join(fixture.logDirectory, name);
    await writeFile(file, content);
    await chmod(file, 0o640);
    return file;
  };

  test('its generations enter the window as one source and a reset preview removes each', async () => {
    fixture = await createEpochHost();
    const last = await generation(
      'backend-candidate-863ce1a2-out.log',
      'candidate start\n',
    );
    const older = await generation(
      `backend-candidate-${'a'.repeat(40)}-out.log`,
      'older candidate\n',
    );
    await generation('backend-candidate-notacommit-out.log', 'not a generation\n');
    await generation('backend-candidate-863ce1a2-error.log', 'another stream\n');
    const declaration: ExtraLogDeclaration = {
      id: 'backend-candidate-out',
      kind: 'app',
      path: path.join(fixture.logDirectory, 'backend-candidate-{commit}-out.log'),
      perCommit: true,
    };
    const host = { ...fixture.host(), extraLogs: [declaration] };
    const preview = await previewReset(host);
    const family = preview.files.filter(
      (file) => file.origin === 'backend-candidate-out',
    );
    expect(family.map((file) => [file.path, file.kind, file.action])).toEqual([
      [last, 'extra-commit-generation', 'remove'],
      [older, 'extra-commit-generation', 'remove'],
    ]);
    const sources = windowSources(await collectLogInventory(host));
    expect(sources.find((source) => source.id === 'backend-candidate-out')).toMatchObject(
      {
        kind: 'app',
        files: [last, older],
        unlisted: [],
      },
    );
  });

  test('a family with no file yet is a source with none, named as such', async () => {
    fixture = await createEpochHost();
    const found = await inventory([
      {
        id: 'frontend-candidate-out',
        kind: 'app',
        path: path.join(fixture.logDirectory, 'frontend-candidate-{commit}-out.log'),
        perCommit: true,
      },
    ]);
    expect(found.unavailable).toContainEqual({
      origin: 'frontend-candidate-out',
      reason: 'no-commit-generation: frontend-candidate-{commit}-out.log',
    });
  });

  test('the placeholder stands once in the file name of a per-commit log and nowhere else', () => {
    const parse = (declaration: object) =>
      ExtraLogDeclarationSchema.safeParse({ id: 'family', kind: 'app', ...declaration })
        .success;
    expect(parse({ path: '/srv/a/state/logs/x-{commit}-out.log', perCommit: true })).toBe(
      true,
    );
    expect(parse({ path: '/srv/a/state/logs/x-out.log', perCommit: true })).toBe(false);
    expect(parse({ path: '/srv/{commit}/x-{commit}.log', perCommit: true })).toBe(false);
    expect(parse({ path: '/srv/a/x-{commit}-{commit}.log', perCommit: true })).toBe(
      false,
    );
    expect(
      parse({ path: '/srv/a/x-{commit}.log', perCommit: true, rotations: true }),
    ).toBe(false);
    expect(parse({ path: '/srv/a/x-{commit}.log' })).toBe(false);
  });
});
