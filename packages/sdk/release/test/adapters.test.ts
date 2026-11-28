import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { selectActivationDecision } from '../src/adapters/activation-decision.ts';
import {
  hasProvenPm2BootDefinition,
  isCanonicalPm2App,
  isStructurallyCanonical,
  type Pm2App,
  parseManagedPm2Apps,
} from '../src/adapters/pm2-definition.ts';
import { planPm2Mutation } from '../src/adapters/pm2-mutation.ts';
import { assertBindingPaths } from '../src/adapters/process-binding-assertions.ts';
import { assertReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

describe('process supervisor adapter', () => {
  test('filters unrelated processes and rejects stale runtime paths', () => {
    const currentLink = '/srv/example-service/current';
    const stateRoot = '/srv/example-service/state';
    const releaseRoot = '/srv/example-service/releases/fixture';
    const sha = 'a'.repeat(40);
    const canonical: Pm2App = {
      name: 'example-api',
      pid: 42,
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 1,
        pm_cwd: `${releaseRoot}/services/api`,
        pm_exec_path: `${releaseRoot}/services/api/dist/index.js`,
        exec_interpreter: 'none',
        exec_mode: 'fork_mode',
        log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
        args: [],
        pm_out_log_path: `${stateRoot}/logs/api-out.log`,
        pm_err_log_path: `${stateRoot}/logs/api-error.log`,
        pm_log_path: `${stateRoot}/logs/api-combined.log`,
        RUNTIME_DATA_ROOT: stateRoot,
        DEVKIT_RELEASE_SHA: sha,
        DEVKIT_RELEASE_ROOT: releaseRoot,
        DEVKIT_RELEASE_STATE_ROOT: stateRoot,
      },
    };
    const managed = parseManagedPm2Apps(portableProject, [
      { name: 'unrelated', pm2_env: { status: 'online' } },
      canonical,
    ]);
    expect(managed.map((app) => app.name)).toEqual(['example-api']);
    expect(() => parseManagedPm2Apps(portableProject, [canonical, canonical])).toThrow(
      'Duplicate managed PM2 process',
    );

    const context = {
      project: portableProject,
      sha,
      releaseRoot,
      currentLink,
      stateRoot,
    };
    expect(isCanonicalPm2App(context, canonical)).toBeTrue();
    for (const writer of [
      { log_date_format: undefined },
      { log_date_format: 'YYYY-MM-DDTHH:mm:ss' },
      { time: true },
      { exec_mode: 'cluster_mode' },
      { log_type: 'json' },
    ]) {
      const drifted = parseManagedPm2Apps(portableProject, [
        {
          ...canonical,
          pm2_env: { ...canonical.pm2_env, ...writer },
        },
      ])[0];
      if (!drifted) throw new Error('Writer drift fixture missing');
      expect(
        hasProvenPm2BootDefinition(context, drifted, { sha, releaseRoot, outputs: {} }),
      ).toBe(true);
      expect(isCanonicalPm2App(context, drifted)).toBe(false);
      expect(isStructurallyCanonical(context, drifted)).toBe(false);
    }
    expect(
      isCanonicalPm2App(context, {
        ...canonical,
        pm2_env: {
          ...canonical.pm2_env,
          RUNTIME_DATA_ROOT: `${stateRoot}-stale`,
        },
      }),
    ).toBeFalse();
  });

  test('accepts only completely unbound PM2 metadata', () => {
    const legacy = {
      name: 'example-api',
      pid: 7,
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 1,
        pm_cwd: '/srv/project-owned',
        pm_exec_path: '/srv/project-owned/api.js',
        pm_out_log_path: '/srv/project-owned/out.log',
        pm_err_log_path: '/srv/project-owned/error.log',
        pm_log_path: '/srv/project-owned/combined.log',
      },
    };
    const [parsed] = parseManagedPm2Apps(portableProject, [legacy]);
    expect(parsed?.name).toBe('example-api');
    expect(() =>
      parseManagedPm2Apps(portableProject, [
        {
          ...legacy,
          pm2_env: { ...legacy.pm2_env, DEVKIT_RELEASE_SHA: 'a'.repeat(40) },
        },
      ]),
    ).toThrow('Partial DevKit release binding metadata');
    expect(() =>
      parseManagedPm2Apps(portableProject, [
        {
          ...legacy,
          pm2_env: {
            ...legacy.pm2_env,
            DEVKIT_RELEASE_SHA: 'corrupt',
            DEVKIT_RELEASE_ROOT: 'relative/root',
          },
        },
      ]),
    ).toThrow();
  });

  test('rejects undeclared rollback environment and identity paths outside the release', () => {
    const sha = 'a'.repeat(40);
    const releaseRoot = `/srv/example-service/releases/${sha}`;
    const stateRoot = '/srv/example-service/state';
    const base = {
      DEVKIT_RELEASE_SHA: sha,
      DEVKIT_RELEASE_ROOT: releaseRoot,
      DEVKIT_RELEASE_STATE_ROOT: stateRoot,
      RUNTIME_DATA_ROOT: stateRoot,
    };
    expect(() =>
      assertReleaseProcessBindingEnvironment(
        portableProject,
        'example-api',
        { sha, releaseRoot, stateRoot },
        { ...base, DEVKIT_RELEASE_COMMAND: 'arbitrary' },
      ),
    ).toThrow('environment name is not declared');
    expect(() =>
      assertReleaseProcessBindingEnvironment(
        portableProject,
        'example-api',
        { sha, releaseRoot, stateRoot },
        {
          ...base,
          DEVKIT_RELEASE_IDENTITY_FILE: '/tmp/caller-selected.json',
        },
      ),
    ).toThrow('inside the immutable release');
  });

  test('skips only a verified healthy canonical activation', () => {
    expect(
      selectActivationDecision({
        sameRelease: true,
        previouslyVerified: true,
        registered: true,
        healthy: true,
        structurallyCanonical: true,
        targetCanonical: true,
      }),
    ).toEqual({ action: 'skip', reason: 'verified-same-target' });
    expect(
      selectActivationDecision({
        sameRelease: false,
        previouslyVerified: false,
        registered: true,
        healthy: true,
        structurallyCanonical: true,
        targetCanonical: false,
      }),
    ).toEqual({ action: 'reconcile', reason: 'target-binding-change' });
    expect(
      selectActivationDecision({
        sameRelease: true,
        previouslyVerified: false,
        registered: true,
        healthy: true,
        structurallyCanonical: true,
        targetCanonical: true,
      }),
    ).toEqual({ action: 'reload', reason: 'same-target-refresh' });
    expect(
      selectActivationDecision({
        sameRelease: true,
        previouslyVerified: true,
        registered: true,
        healthy: true,
        structurallyCanonical: false,
        targetCanonical: false,
      }),
    ).toEqual({ action: 'reconcile', reason: 'definition-drift' });
  });

  test('builds PM2 mutation batches without skipped processes', () => {
    expect(
      planPm2Mutation(
        {
          backend: 'reload',
          frontend: 'skip',
          worker: 'reconcile',
        },
        new Set(['backend', 'frontend', 'worker']),
      ),
    ).toEqual({
      reconcile: ['worker'],
      reload: ['backend'],
      stale: ['worker'],
      stopWaves: [['worker']],
      save: true,
    });
  });

  test('rejects process identity probes before activation', () => {
    expect(() =>
      defineReleaseProject({
        ...portableProject,
        probes: [
          {
            id: 'premature-process-identity',
            phase: 'pre-activation',
            process: 'example-api',
            async verify() {},
          },
        ],
      }),
    ).toThrow('process-bound probe must be post-activation');
  });
});

describe('migration adapter', () => {
  test('allows additive SQL and blocks every configured destructive class', async () => {
    const database = portableProject.database;
    if (!database) throw new Error('Portable database capability is missing');
    const root = await tempRoot('release-migrations-');
    const cases = [
      ['additive', 'ALTER TABLE "Record" ADD COLUMN "note" TEXT;', false],
      ['drop', 'ALTER TABLE "Record" DROP COLUMN "note";', true],
      ['rename', 'ALTER TABLE "Record" RENAME COLUMN "old" TO "next";', true],
      ['required', 'ALTER TABLE "Record" ALTER COLUMN "note" SET NOT NULL;', true],
      ['truncate', 'TRUNCATE TABLE "Record";', true],
    ];
    for (const [name, sql, unsafe] of cases) {
      if (
        typeof name !== 'string' ||
        typeof sql !== 'string' ||
        typeof unsafe !== 'boolean'
      ) {
        throw new Error('Migration fixture is malformed');
      }
      const migrationRoot = path.join(root, 'database/migrations', name);
      await mkdir(migrationRoot, { recursive: true });
      await writeFile(path.join(migrationRoot, 'migration.sql'), `${sql}\n`);
      const result = database.adapter.assertSafe(
        { releaseRoot: root, environment: {} },
        {
          ready: false,
          pending: [name],
          details: name,
        },
      );
      if (unsafe) {
        await expect(result).rejects.toThrow('requires a maintenance verdict');
      } else {
        await expect(result).resolves.toEqual([
          { migration: name, basis: 'sql-scan', reason: null },
        ]);
      }
    }
  });

  test('names the release a stray binding path actually points at', () => {
    const releaseRoot = '/srv/example-service/releases/target';
    const otherRelease = '/srv/example-service/releases/previous';

    expect(() =>
      assertBindingPaths({
        name: 'example-api',
        cwd: `${otherRelease}/services/api`,
        executable: `${releaseRoot}/services/api/dist/index.js`,
        releaseRoot,
      }),
    ).toThrow(
      `Process cwd is outside its binding: example-api resolved to ${otherRelease}/services/api, expected a path inside ${releaseRoot}`,
    );

    expect(() =>
      assertBindingPaths({
        name: 'example-api',
        cwd: `${releaseRoot}/services/api`,
        executable: `${otherRelease}/services/api/dist/index.js`,
        releaseRoot,
      }),
    ).toThrow(
      `Process executable is outside its binding: example-api resolved to ${otherRelease}/services/api/dist/index.js`,
    );

    expect(() =>
      assertBindingPaths({
        name: 'example-api',
        cwd: releaseRoot,
        executable: `${releaseRoot}/services/api/dist/index.js`,
        releaseRoot,
      }),
    ).not.toThrow();

    /* A sibling release whose path merely shares the prefix is still outside. */
    expect(() =>
      assertBindingPaths({
        name: 'example-api',
        cwd: `${releaseRoot}-other/services/api`,
        executable: `${releaseRoot}/services/api/dist/index.js`,
        releaseRoot,
      }),
    ).toThrow('Process cwd is outside its binding');
  });
});
