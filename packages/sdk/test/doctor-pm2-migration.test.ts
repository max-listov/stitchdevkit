import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { pm2MigrationDoctorCheck } from '../src/doctor-pm2-migration.ts';

const tempRoot = temporaryRoots();
const runMigrationCheck = pm2MigrationDoctorCheck;

function makeTempRepo(): Promise<string> {
  return tempRoot('devkit-doctor-pm2-migration-');
}

describe('devkit-doctor PM2 migration helper', () => {
  test('returns null on a clean systemd / defineApp repository', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      "import { defineApp } from 'stitchdevkit/release';\nexport default defineApp({ id: 'sample', roles: [] });\n",
    );
    await writeFile(
      path.join(root, 'devkit.dev.ts'),
      "import { defineDevStand } from 'stitchdevkit/release';\nexport default defineDevStand({ id: 'sample-dev', roles: [] });\n",
    );
    expect(await pm2MigrationDoctorCheck(root)).toBeNull();
  });

  test('detects ecosystem*.config.*, createPm2Supervisor, runtime.mode, and stopExitPolicy with exact guidance', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'scripts/release'), { recursive: true });
    await writeFile(
      path.join(root, 'ecosystem.config.cjs'),
      'module.exports = { apps: [{ name: "api" }] };\n',
    );
    await writeFile(
      path.join(root, 'scripts/release/project-config.ts'),
      [
        "import { createPm2Supervisor } from 'stitchdevkit/release';",
        'export const config = {',
        '  processSupervisor: createPm2Supervisor({}),',
        "  runtime: { targetId: 'api', mode: 'pm2' },",
        "  stopExitPolicy: { kind: 'signal-exit-code', codes: [130, 143] },",
        '};',
        '',
      ].join('\n'),
    );

    const check = await pm2MigrationDoctorCheck(root);
    expect(check).not.toBeNull();
    expect(check?.id).toBe('pm2-migration');
    expect(check?.status).toBe('warning');
    expect(check?.blocking).toBe(false);
    expect(check?.detail).toContain('ecosystem.config.cjs [ecosystem-config]');
    expect(check?.detail).toContain('devkit.dev.ts');
    expect(check?.detail).toContain(
      'scripts/release/project-config.ts [create-pm2-supervisor]',
    );
    expect(check?.detail).toContain('defineApp');
    expect(check?.detail).toContain('scripts/release/project-config.ts [runtime-mode]');
    expect(check?.detail).toContain(
      'scripts/release/project-config.ts [stop-exit-policy]',
    );
    expect(check?.detail).toContain('shutdown.gracePeriodMs');
  });

  test('ignores docs, tests, and node_modules', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, 'docs/research'), { recursive: true });
    await mkdir(path.join(root, 'node_modules/pkg'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/research/old.ts'),
      'const x = createPm2Supervisor;\n',
    );
    await writeFile(
      path.join(root, 'node_modules/pkg/index.js'),
      'const y = stopExitPolicy;\n',
    );
    await writeFile(path.join(root, 'migration.test.ts'), 'const z = runtime.mode;\n');
    expect(await runMigrationCheck(root)).toBeNull();
  });

  test('skips .release-artifacts, generated oversized files (>256 KiB), and 0-byte files without crashing while still reporting real findings', async () => {
    const root = await makeTempRepo();
    await mkdir(path.join(root, '.release-artifacts'), { recursive: true });
    await mkdir(path.join(root, '.output'), { recursive: true });
    await mkdir(path.join(root, 'packages/db/src/generated'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });

    const oversizedPayload = `export const generated = "${'x'.repeat(300 * 1024)}";\n`;
    await writeFile(
      path.join(root, '.release-artifacts/release-launcher-guardian.js'),
      `${oversizedPayload}\n// runtime.mode\n`,
    );
    await writeFile(
      path.join(root, '.output/server.js'),
      `${oversizedPayload}\n// runtime.mode\n`,
    );
    await writeFile(
      path.join(root, 'packages/db/src/generated/client.ts'),
      oversizedPayload,
    );
    await writeFile(path.join(root, 'src/empty.ts'), '');

    expect(await runMigrationCheck(root)).toBeNull();

    /* Positive control: real obsolete supervisor usage beside oversized/empty files is still detected. */
    await writeFile(
      path.join(root, 'src/legacy.ts'),
      'export const config = { mode: runtime.mode };\n',
    );
    const check = await runMigrationCheck(root);
    expect(check).not.toBeNull();
    expect(check?.detail).toContain('src/legacy.ts [runtime-mode]');
    expect(check?.detail).not.toContain('.release-artifacts');
    expect(check?.detail).not.toContain('.output');
  });
});
