import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { selectActivationDecision } from '../src/adapters/activation-decision.ts';
import { assertBindingPaths } from '../src/adapters/process-binding-assertions.ts';
import { assertReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

describe('process supervisor adapter', () => {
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

  test('rejects process identity probes before activation', () => {
    expect(() =>
      boundReleaseProject({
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
