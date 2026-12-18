import { describe, expect, test } from 'bun:test';
import { ProductionRuntimeManifestSchema } from '../src/contract/runtime-manifest.ts';
import { readPorcelainRecords } from '../src/engine/git-porcelain.ts';
import { createEngineOwnedReleasePaths } from '../src/engine/owned-release-paths.ts';
import type { PreparedIgnored } from '../src/engine/prepared-ignored.ts';
import {
  judgeRegisteredWorktree,
  readManifestTargets,
} from '../src/engine/stages/cleanup/registered-worktree.ts';
import { SYSTEMD_UNIT_ARTIFACT_DIRECTORY } from '../src/supervisor/systemd-boot-binding.ts';

const NO_UNITS = createEngineOwnedReleasePaths();

/** A worktree that Git reads cleanly and nothing locks; a case changes what it is about. */
function judge(changes: Partial<Parameters<typeof judgeRegisteredWorktree>[0]> = {}) {
  return judgeRegisteredWorktree({
    locked: false,
    statusExitCode: 0,
    statusLines: [''],
    engineOwnedPaths: NO_UNITS,
    preparedIgnored: { kind: 'recorded', entries: new Set() },
    unreachableBy: undefined,
    ...changes,
  });
}

describe('a registered worktree is removed only when nothing in it can be somebody’s only copy', () => {
  test('a clean checkout is safe and tolerates nothing', () => {
    expect(judge()).toEqual({ safe: true, drift: [], unjudgedIgnored: 0 });
  });

  test('a locked worktree is refused before anything else is read from it', () => {
    expect(judge({ locked: true, statusExitCode: 128, statusLines: [' M a'] })).toEqual({
      safe: false,
      reason: 'registered worktree is locked',
    });
  });

  test('a failed git status is refused, never read as clean', () => {
    expect(judge({ statusExitCode: 128 })).toEqual({
      safe: false,
      reason: 'git status failed in the registered worktree',
    });
    expect(judge({ statusExitCode: null })).toMatchObject({ safe: false });
  });

  test('a modified tracked file is drift and refuses with its line', () => {
    expect(judge({ statusLines: [' M src/app.ts', ''] })).toEqual({
      safe: false,
      reason: 'registered worktree contains unknown or dirty content:  M src/app.ts',
    });
  });

  test('the reason names three lines and counts the rest', () => {
    const lines = ['?? a', '?? b', '?? c', '?? d', '?? e'];
    expect(judge({ statusLines: lines })).toEqual({
      safe: false,
      reason:
        'registered worktree contains unknown or dirty content: ?? a, ?? b, ?? c and 2 more',
    });
  });

  test('the release record the engine writes is not drift', () => {
    expect(judge({ statusLines: ['?? .release.json'] })).toEqual({
      safe: true,
      drift: [],
      unjudgedIgnored: 0,
    });
  });

  test('an untracked file the engine owns is not drift, and one it does not own is', () => {
    const owned = createEngineOwnedReleasePaths(['app.service']);
    expect(
      judge({
        engineOwnedPaths: owned,
        statusLines: [`?? ${SYSTEMD_UNIT_ARTIFACT_DIRECTORY}/app.service`],
      }),
    ).toEqual({
      safe: true,
      drift: [],
      unjudgedIgnored: 0,
    });
    expect(
      judge({
        engineOwnedPaths: owned,
        statusLines: [`?? ${SYSTEMD_UNIT_ARTIFACT_DIRECTORY}/other.service`],
      }),
    ).toMatchObject({
      safe: false,
    });
  });

  describe('a release no rollback can reach', () => {
    const unreachableBy = 'sealed under another deployment identity';

    test('tolerates rewritten tracked files and reports them', () => {
      expect(judge({ unreachableBy, statusLines: [' M a.ts', ' M b.ts'] })).toEqual({
        safe: true,
        drift: [' M a.ts', ' M b.ts'],
        unjudgedIgnored: 0,
      });
    });

    test('still refuses an untracked file, where a lone copy lives', () => {
      expect(
        judge({ unreachableBy, statusLines: [' M a.ts', '?? notes.txt'] }),
      ).toMatchObject({
        safe: false,
        reason: expect.stringContaining('?? notes.txt'),
      });
    });

    test('still refuses an ignored file', () => {
      expect(judge({ unreachableBy, statusLines: ['!! cache'] })).toMatchObject({
        safe: false,
      });
    });

    test('is not exempt from a lock or a failed status', () => {
      expect(judge({ unreachableBy, locked: true })).toMatchObject({ safe: false });
      expect(judge({ unreachableBy, statusExitCode: 1 })).toMatchObject({ safe: false });
    });
  });

  describe('ignored content', () => {
    const recorded = (...entries: string[]): PreparedIgnored => ({
      kind: 'recorded',
      entries: new Set(entries),
    });

    test('what the preparation recorded, or lies inside a directory it recorded, is not drift', () => {
      expect(
        judge({
          preparedIgnored: recorded('node_modules/', 'next-env.d.ts'),
          statusLines: [
            '!! node_modules/',
            '!! next-env.d.ts',
            '!! node_modules/.cache/x',
          ],
        }),
      ).toEqual({ safe: true, drift: [], unjudgedIgnored: 0 });
    });

    test('an ignored entry the preparation did not leave refuses with its line', () => {
      expect(
        judge({
          preparedIgnored: recorded('node_modules/'),
          statusLines: ['!! node_modules/', '!! logs/'],
        }),
      ).toEqual({
        safe: false,
        reason: 'registered worktree contains unknown or dirty content: !! logs/',
      });
    });

    test('a file of the same prefix is not inside a recorded directory', () => {
      expect(
        judge({ preparedIgnored: recorded('dist/'), statusLines: ['!! dist-old'] }),
      ).toMatchObject({ safe: false });
    });

    test('a release prepared before the inventory tolerates its ignored entries and counts them', () => {
      expect(
        judge({
          preparedIgnored: { kind: 'absent' },
          statusLines: ['!! logs/', '!! dist/'],
        }),
      ).toEqual({ safe: true, drift: [], unjudgedIgnored: 2 });
      expect(
        judge({ preparedIgnored: { kind: 'absent' }, statusLines: ['!! logs/', '?? x'] }),
      ).toMatchObject({ safe: false });
    });

    test('an unreadable inventory refuses a worktree with ignored content', () => {
      expect(
        judge({ preparedIgnored: { kind: 'unreadable' }, statusLines: ['!! logs/'] }),
      ).toEqual({
        safe: false,
        reason: 'the inventory of what the preparation left ignored is unreadable',
      });
      expect(judge({ preparedIgnored: { kind: 'unreadable' } })).toMatchObject({
        safe: true,
      });
    });

    test('an engine-owned file the project ignores is not drift', () => {
      expect(judge({ statusLines: ['!! .release.json'] })).toEqual({
        safe: true,
        drift: [],
        unjudgedIgnored: 0,
      });
    });
  });

  test('the same rewritten file in a release a rollback can reach is refused', () => {
    expect(judge({ statusLines: [' M a.ts'] })).toMatchObject({ safe: false });
  });
});

describe('the manifest of a release being removed is read, not required', () => {
  const unitSha = 'a'.repeat(64);
  const timerSha = 'b'.repeat(64);
  const policySha = 'c'.repeat(64);

  test('a missing, unparseable or foreign manifest names no target', () => {
    expect(readManifestTargets(null)).toEqual([]);
    expect(readManifestTargets('')).toEqual([]);
    expect(readManifestTargets('{not json')).toEqual([]);
    expect(readManifestTargets(JSON.stringify({ schema: 'something-older' }))).toEqual(
      [],
    );
    expect(
      readManifestTargets(
        JSON.stringify({ schema: 'runtime-manifest/v1', targets: 'not-an-array' }),
      ),
    ).toEqual([]);
  });

  test('reads systemd unit and journal ownership from a historical runtime-manifest/v1 rejected by the strict namespace regex', () => {
    const legacyManifest = {
      schema: 'runtime-manifest/v1',
      identity: {
        schemaVersion: 1,
        projectId: 'sample-app',
        deploymentId: 'primary',
        environment: 'production',
      },
      releaseSha: '1'.repeat(40),
      rollbackIdentity: null,
      policy: {
        mode: 'production',
        dev: false,
        watch: false,
        hmr: false,
        build: false,
        typecheck: false,
      },
      targets: [
        {
          id: 'sample-app',
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 200, cpuPercent: 100 },
          kind: 'systemd',
          unit: 'sample-app.service',
          operator: {
            app: 'sample-app',
            process: 'sample-app',
            log: {
              kind: 'journal',
              namespace: 'legacy-cb980552199569d85f6c663c',
            },
            boot: {
              unitFragmentSha256: unitSha,
              executable: 'dist/index.js',
              cwd: '.',
              environmentFile: 'runtime/systemd/sample-app.environment',
              logLifecycle: {
                schema: 'managed-log-lifecycle-evidence/v1',
                status: 'ready',
                authority: 'systemd-journal-namespace',
                namespace: 'legacy-cb980552199569d85f6c663c',
                policySha256: policySha,
                desired: {
                  schema: 'managed-log-lifecycle/v1',
                  authority: 'systemd-journal-namespace',
                  maxUseBytes: 268_435_456,
                  maxRetentionSec: 1_209_600,
                  retainedGenerations: 8,
                  compression: true,
                },
                effective: null,
                reason: null,
              },
              probe: { kind: 'application-state', timeoutMs: 30_000 },
            },
          },
        },
        {
          id: 'retired-worker',
          kind: 'retired-supervisor',
          processName: 'retired-worker',
        },
      ],
      routes: [],
    };
    expect(ProductionRuntimeManifestSchema.safeParse(legacyManifest).success).toBe(false);
    expect(readManifestTargets(JSON.stringify(legacyManifest))).toEqual([
      {
        kind: 'systemd',
        unit: 'sample-app.service',
        operator: {
          boot: {
            unitFragmentSha256: unitSha,
            logLifecycle: { policySha256: policySha },
          },
        },
      },
    ]);
  });

  test('reads scheduled targets with legacy namespaces and tolerates null logLifecycle without granting journal ownership', () => {
    const manifest = {
      schema: 'runtime-manifest/v1',
      targets: [
        {
          kind: 'systemd',
          unit: 'nightly-sync.service',
          operator: {
            log: { kind: 'journal', namespace: 'legacy-00112233445566778899aabb' },
            schedule: {
              timer: 'nightly-sync.timer',
              unitFragmentSha256: unitSha,
              timerFragmentSha256: timerSha,
            },
          },
        },
        {
          kind: 'systemd',
          unit: 'plain-api.service',
          operator: {
            boot: {
              unitFragmentSha256: unitSha,
              logLifecycle: null,
            },
          },
        },
      ],
    };
    expect(readManifestTargets(JSON.stringify(manifest))).toEqual([
      {
        kind: 'systemd',
        unit: 'nightly-sync.service',
        operator: {
          schedule: {
            timer: 'nightly-sync.timer',
            unitFragmentSha256: unitSha,
            timerFragmentSha256: timerSha,
          },
        },
      },
      {
        kind: 'systemd',
        unit: 'plain-api.service',
        operator: {
          boot: {
            unitFragmentSha256: unitSha,
            logLifecycle: null,
          },
        },
      },
    ]);
  });

  test('negative controls: rejects traversal unit/timer names and malformed boot or logLifecycle entries', () => {
    const manifest = {
      schema: 'runtime-manifest/v1',
      targets: [
        {
          kind: 'systemd',
          unit: '../escape.service',
          operator: { boot: { unitFragmentSha256: unitSha } },
        },
        {
          kind: 'systemd',
          unit: 'sub/app.service',
          operator: { boot: { unitFragmentSha256: unitSha } },
        },
        {
          kind: 'systemd',
          unit: 'app.txt',
          operator: { boot: { unitFragmentSha256: unitSha } },
        },
        {
          kind: 'systemd',
          unit: 'job.service',
          operator: {
            schedule: {
              timer: '../escape.timer',
              unitFragmentSha256: unitSha,
              timerFragmentSha256: timerSha,
            },
          },
        },
        {
          kind: 'systemd',
          unit: 'unproven-boot.service',
          operator: { boot: {} },
        },
        {
          kind: 'systemd',
          unit: 'unproven-journal.service',
          operator: { boot: { unitFragmentSha256: unitSha, logLifecycle: {} } },
        },
      ],
    };
    expect(readManifestTargets(JSON.stringify(manifest))).toEqual([]);
  });
});

describe('git status -z records', () => {
  test('a path is read unquoted, the first record keeps its columns, a rename skips its origin', () => {
    expect(
      readPorcelainRecords(
        ' M src/app.ts\0?? only copy.sql\0R  new name\0old name\0!! dist/\0',
      ),
    ).toEqual([
      { status: ' M', path: 'src/app.ts' },
      { status: '??', path: 'only copy.sql' },
      { status: 'R ', path: 'new name' },
      { status: '!!', path: 'dist/' },
    ]);
  });
});
