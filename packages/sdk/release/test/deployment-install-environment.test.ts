import { describe, expect, test } from 'bun:test';
import { lstat, readdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalDigest,
  fileSha256,
  lstatOrNull,
  mkdirExactMode,
  writeFileExactMode,
} from 'stitchdevkit';
import {
  assertCanaryAbsentUnder,
  createEnvInstallFixture,
  snapshotTree,
} from './fixtures/deployment-install-environment.ts';

const encoder = new TextEncoder();

describe('deployment-install CLI environment provisioning', () => {
  test('refuses invalid flags, plan-changed, mismatched path, symlinks, reserved vars and malformed dotenv without writes or leaks', async () => {
    const node = await createEnvInstallFixture();
    await node.releaseFixture('1.0.0');

    const preview = await node.invoke('plan');
    if (preview.result.status !== 'planned') throw new Error(preview.stderr);
    const digest = preview.result.plan.digest;
    const canary = 'CANARY_REFUSED_SECRET_774411';
    const validStdin = encoder.encode(`APP_SECRET=${canary}\n`);

    // plan mode rejects env flags (exit 2, invalid-request)
    const planWithPath = await node.invoke('plan', [
      '--environment-path',
      node.environmentFile,
    ]);
    expect(planWithPath.exitCode).toBe(2);
    expect(planWithPath.result).toMatchObject({
      status: 'refused',
      code: 'invalid-request',
    });

    const planWithStdin = await node.invoke('plan', ['--environment-stdin'], {
      stdin: validStdin,
    });
    expect(planWithStdin.exitCode).toBe(2);
    expect(planWithStdin.result).toMatchObject({
      status: 'refused',
      code: 'invalid-request',
    });

    // partial flags on apply rejected (exit 2, invalid-request)
    const onlyPath = await node.invoke('apply', [
      '--confirm',
      digest,
      '--environment-path',
      node.environmentFile,
    ]);
    expect(onlyPath.exitCode).toBe(2);
    expect(onlyPath.result).toMatchObject({
      status: 'refused',
      code: 'invalid-request',
    });

    const onlyStdin = await node.invoke(
      'apply',
      ['--confirm', digest, '--environment-stdin'],
      { stdin: validStdin },
    );
    expect(onlyStdin.exitCode).toBe(2);
    expect(onlyStdin.result).toMatchObject({
      status: 'refused',
      code: 'invalid-request',
    });

    // plan-changed leaves pre-existing env file, runtimeRoot and nodeRoot completely untouched
    const priorContent = 'APP_SECRET=PRIOR_STABLE_SECRET_1001\n';
    await mkdirExactMode(path.dirname(node.environmentFile), {
      mode: 0o750,
      recursive: true,
    });
    await writeFileExactMode(node.environmentFile, priorContent, { mode: 0o600 });
    const priorHash = await fileSha256(node.environmentFile);
    const stateBeforePlanChanged = await Promise.all([
      snapshotTree(node.nodeRoot),
      snapshotTree(node.runtimeRoot),
    ]);

    const stale = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      {
        stdin: validStdin,
        preflight: 'console.log("drift-preflight")',
      },
    );
    expect(stale.exitCode).toBe(1);
    expect(stale.result).toMatchObject({
      status: 'refused',
      code: 'plan-changed',
      confirmedDigest: digest,
    });
    expect(await fileSha256(node.environmentFile)).toBe(priorHash);
    expect((await stat(node.environmentFile)).mode & 0o777).toBe(0o600);
    expect(await lstatOrNull(node.backupDir)).toBeNull();
    expect(
      await Promise.all([snapshotTree(node.nodeRoot), snapshotTree(node.runtimeRoot)]),
    ).toEqual(stateBeforePlanChanged);
    expect(stale.stdout + stale.stderr).not.toContain(canary);

    // mismatched --environment-path refused before write
    const wrongPath = path.join(node.runtimeRoot, 'state', 'wrong.env');
    const mismatched = await node.invoke(
      'apply',
      ['--confirm', digest, '--environment-path', wrongPath, '--environment-stdin'],
      { stdin: validStdin },
    );
    expect(mismatched.exitCode).toBe(1);
    expect(mismatched.result).toMatchObject({
      status: 'refused',
      code: 'installation-failed',
    });
    expect(mismatched.stderr).toContain('deployment-install-environment-path-mismatch');
    expect(await lstatOrNull(wrongPath)).toBeNull();
    expect(await fileSha256(node.environmentFile)).toBe(priorHash);
    expect(mismatched.stdout + mismatched.stderr).not.toContain(canary);

    // reserved engine variable refused without leaking canary
    const reserved = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      {
        stdin: encoder.encode(
          `APP_SECRET=${canary}\nDEVKIT_APPLICATION_ACTIVATION_CONTEXT=injected_${canary}\n`,
        ),
      },
    );
    expect(reserved.exitCode).toBe(1);
    expect(reserved.stderr).toContain('environment-content-reserved-name');
    expect(reserved.stdout + reserved.stderr).not.toContain(canary);
    expect(await fileSha256(node.environmentFile)).toBe(priorHash);

    // malformed dotenv line refused without leaking canary
    const malformed = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      {
        stdin: encoder.encode(`APP_SECRET=${canary}\nMALFORMED_LINE_${canary}\n`),
      },
    );
    expect(malformed.exitCode).toBe(1);
    expect(malformed.stderr).toContain('environment-content-syntax-error');
    expect(malformed.stdout + malformed.stderr).not.toContain(canary);
    expect(await fileSha256(node.environmentFile)).toBe(priorHash);

    // symlink target refused
    await rm(node.environmentFile);
    const outsideTarget = path.join(node.root, 'outside.env');
    await writeFileExactMode(outsideTarget, 'OUTSIDE=1\n', { mode: 0o600 });
    await symlink(outsideTarget, node.environmentFile);
    const symRefused = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      { stdin: validStdin },
    );
    expect(symRefused.exitCode).toBe(1);
    expect(symRefused.stderr).toContain('deployment-install-environment-path-symlink');
    expect(symRefused.stdout + symRefused.stderr).not.toContain(canary);
    expect(await readFile(outsideTarget, 'utf8')).toBe('OUTSIDE=1\n');
    expect(await lstatOrNull(node.backupDir)).toBeNull();
  }, 60_000);

  test('fresh install provisions 0600 env atomically under permissive umask, runner reads secret, zero leaks, and already-installed does not overwrite', async () => {
    const node = await createEnvInstallFixture();
    await node.releaseFixture('1.0.0');
    const preview = await node.invoke('plan');
    if (preview.result.status !== 'planned') throw new Error(preview.stderr);
    const digest = preview.result.plan.digest;

    const secretValue = 'FRESH_INSTALL_SECRET_CANARY_882211';
    const envPayload = encoder.encode(`APP_SECRET=${secretValue}\n`);

    const installed = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      { stdin: envPayload, umask: '0000' },
    );
    if (installed.exitCode !== 0) throw new Error(installed.stderr);
    expect(installed.result.status).toBe('installed');

    // Exact 0600 mode even under umask 0000
    const envStat = await lstat(node.environmentFile);
    expect(envStat.isFile()).toBe(true);
    expect(envStat.mode & 0o777).toBe(0o600);
    expect(await readFile(node.environmentFile, 'utf8')).toBe(
      `APP_SECRET=${secretValue}\n`,
    );

    // Runner probe read the provisioned secret during first activation
    expect(await readFile(node.observedHashFile, 'utf8')).toBe(
      canonicalDigest(secretValue),
    );

    // No backup created for fresh install
    expect(await lstatOrNull(node.backupDir)).toBeNull();

    // Secret canary absent from stdout, stderr, plan, attempts, receipts, stage logs, manifests, catalog
    expect(installed.stdout).not.toContain(secretValue);
    expect(installed.stderr).not.toContain(secretValue);
    await assertCanaryAbsentUnder(
      [node.runtimeRoot, node.nodeRoot],
      secretValue,
      new Set([path.resolve(node.environmentFile)]),
    );

    // Repeat apply on already-installed with different valid env bytes leaves env file untouched
    const differentSecret = 'REPEAT_APPLY_SHOULD_NOT_OVERWRITE_554433';
    const repeat = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      { stdin: encoder.encode(`APP_SECRET=${differentSecret}\n`) },
    );
    if (repeat.exitCode !== 0) throw new Error(repeat.stderr);
    expect(repeat.result.status).toBe('already-installed');
    expect(await readFile(node.environmentFile, 'utf8')).toBe(
      `APP_SECRET=${secretValue}\n`,
    );
    expect(await lstatOrNull(node.backupDir)).toBeNull();
    expect(repeat.stdout + repeat.stderr).not.toContain(differentSecret);
    await assertCanaryAbsentUnder(
      [node.runtimeRoot, node.nodeRoot],
      differentSecret,
      new Set(),
    );

    // Repeat apply on already-installed with INVALID env content is still refused
    const badRepeat = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      { stdin: encoder.encode('GARBAGE_NOT_ASSIGNMENT\n') },
    );
    expect(badRepeat.exitCode).toBe(1);
    expect(badRepeat.result).toMatchObject({
      status: 'refused',
      code: 'installation-failed',
    });
    expect(badRepeat.stderr).toContain('environment-content-syntax-error');
  }, 90_000);

  test('pre-existing env-file is backed up at 0600 before atomic replacement and runner reads new value', async () => {
    const node = await createEnvInstallFixture();
    await node.releaseFixture('1.0.0');
    const preview = await node.invoke('plan');
    if (preview.result.status !== 'planned') throw new Error(preview.stderr);
    const digest = preview.result.plan.digest;

    const priorBytes = 'APP_SECRET=OLD_PREEXISTING_SECRET_112233\n';
    await mkdirExactMode(path.dirname(node.environmentFile), {
      mode: 0o750,
      recursive: true,
    });
    await writeFileExactMode(node.environmentFile, priorBytes, { mode: 0o600 });

    const nextSecret = 'NEW_PROVISIONED_SECRET_445566';
    const nextBytes = `APP_SECRET=${nextSecret}\n`;
    const applied = await node.invoke(
      'apply',
      [
        '--confirm',
        digest,
        '--environment-path',
        node.environmentFile,
        '--environment-stdin',
      ],
      { stdin: encoder.encode(nextBytes) },
    );
    if (applied.exitCode !== 0) throw new Error(applied.stderr);
    expect(applied.result.status).toBe('installed');

    // New env file is 0600 with new bytes
    expect((await lstat(node.environmentFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(node.environmentFile, 'utf8')).toBe(nextBytes);

    // Backup directory is 0700 and holds one 0600 backup with exact prior bytes
    expect((await lstat(node.backupDir)).mode & 0o777).toBe(0o700);
    const backups = await readdir(node.backupDir);
    expect(backups).toHaveLength(1);
    const backupFile = path.join(node.backupDir, backups[0] ?? '');
    expect((await lstat(backupFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(backupFile, 'utf8')).toBe(priorBytes);

    // Runner read the new secret during activation
    expect(await readFile(node.observedHashFile, 'utf8')).toBe(
      canonicalDigest(nextSecret),
    );

    // Neither secret leaked outside env file and backup
    expect(applied.stdout + applied.stderr).not.toContain(nextSecret);
    await assertCanaryAbsentUnder(
      [node.runtimeRoot, node.nodeRoot],
      nextSecret,
      new Set([path.resolve(node.environmentFile)]),
    );
  }, 90_000);

  test('failed activation restores prior env-file, removes newly created env-file, and leaks no secret canary', async () => {
    // Case A: fresh install fails during post-activation probe -> newly created env-file is removed
    const freshNode = await createEnvInstallFixture();
    await freshNode.releaseFixture('1.0.0');
    const freshPlan = await freshNode.invoke('plan');
    if (freshPlan.result.status !== 'planned') throw new Error(freshPlan.stderr);

    const freshSecret = 'ROLLBACK_FRESH_SECRET_334455';
    await Bun.write(freshNode.failActivationMarker, 'fail\n');
    const freshFailed = await freshNode.invoke(
      'apply',
      [
        '--confirm',
        freshPlan.result.plan.digest,
        '--environment-path',
        freshNode.environmentFile,
        '--environment-stdin',
      ],
      { stdin: encoder.encode(`APP_SECRET=${freshSecret}\n`) },
    );
    expect(freshFailed.exitCode).toBe(1);
    expect(freshFailed.result).toMatchObject({
      status: 'refused',
      code: 'installation-failed',
    });
    expect(await readFile(freshNode.observedHashFile, 'utf8')).toBe(
      canonicalDigest(freshSecret),
    );
    expect(await lstatOrNull(freshNode.environmentFile)).toBeNull();
    expect(freshFailed.stdout + freshFailed.stderr).not.toContain(freshSecret);
    await assertCanaryAbsentUnder(
      [freshNode.runtimeRoot, freshNode.nodeRoot],
      freshSecret,
      new Set(),
    );

    // Case B: pre-existing env-file fails during post-activation probe -> prior bytes restored
    const existingNode = await createEnvInstallFixture();
    await existingNode.releaseFixture('1.0.0');
    const existingPlan = await existingNode.invoke('plan');
    if (existingPlan.result.status !== 'planned') throw new Error(existingPlan.stderr);

    const priorContent = 'APP_SECRET=PRIOR_BEFORE_FAILURE_667788\n';
    await mkdirExactMode(path.dirname(existingNode.environmentFile), {
      mode: 0o750,
      recursive: true,
    });
    await writeFileExactMode(existingNode.environmentFile, priorContent, { mode: 0o600 });

    const failingSecret = 'NEW_SECRET_THAT_FAILS_ACTIVATION_990011';
    await Bun.write(existingNode.failActivationMarker, 'fail\n');
    const existingFailed = await existingNode.invoke(
      'apply',
      [
        '--confirm',
        existingPlan.result.plan.digest,
        '--environment-path',
        existingNode.environmentFile,
        '--environment-stdin',
      ],
      { stdin: encoder.encode(`APP_SECRET=${failingSecret}\n`) },
    );
    expect(existingFailed.exitCode).toBe(1);
    expect(existingFailed.result).toMatchObject({
      status: 'refused',
      code: 'installation-failed',
    });
    expect(await readFile(existingNode.observedHashFile, 'utf8')).toBe(
      canonicalDigest(failingSecret),
    );
    expect((await lstat(existingNode.environmentFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(existingNode.environmentFile, 'utf8')).toBe(priorContent);
    expect(existingFailed.stdout + existingFailed.stderr).not.toContain(failingSecret);
    await assertCanaryAbsentUnder(
      [existingNode.runtimeRoot, existingNode.nodeRoot],
      failingSecret,
      new Set(),
    );
  }, 120_000);
});
