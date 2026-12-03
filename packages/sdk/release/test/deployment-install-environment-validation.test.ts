import { describe, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import {
  canonicalDigest,
  fileSha256,
  lstatOrNull,
  mkdirExactMode,
  writeFileExactMode,
} from 'stitchdevkit';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { DeploymentInstallPlanChanged } from '../src/deployment/install-contract.ts';
import {
  assertDeploymentInstallEnvironmentPath,
  provisionDeploymentEnvironment,
  readBoundedEnvironmentStdin,
} from '../src/deployment/install-environment.ts';
import { runConfirmedInstallation } from '../src/deployment/install-execution.ts';
import { installationProjectDigest } from '../src/deployment/install-identity.ts';
import {
  buildInstallRunner,
  runInstallRunner,
} from '../src/deployment/install-runner.ts';
import { readInstallTarget } from '../src/deployment/install-target.ts';
import {
  PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES,
  validatePrivateRuntimeEnvironmentContent,
} from '../src/engine/env.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { assertReleaseConfigurationCommitted } from '../src/release/configuration-commit.ts';
import { runReleaseCommand } from '../src/runner/runner-run.ts';
import { writeActiveRuntimeManifestSetUnderLock } from '../src/runtime/manifest-registry.ts';
import {
  createEnvInstallFixture,
  envInstallDeployment,
  envInstallNodeId,
} from './fixtures/deployment-install-environment.ts';

const lifecycleNotifierModule = await loadOnDemand(
  () => import('../src/node/release/lifecycle-notifier.ts'),
);

const tempRoot = temporaryRoots();
const encoder = new TextEncoder();

describe('environment content & path validation primitives', () => {
  test('validates valid dotenv including multiline quotes and rejects bare CR, Unicode line separators and malformed syntax without leaking secrets', () => {
    const valid = validatePrivateRuntimeEnvironmentContent(
      encoder.encode(
        [
          '# comment',
          'APP_SECRET=plain-value',
          'export EXPORTED_KEY="double\\nquoted"',
          'ESCAPED_QUOTE="hello \\"world\\""',
          'MULTI_DOUBLE="line one',
          'line two" # trailing comment',
          "MULTI_SINGLE='single one",
          "single two'",
          'EMPTY_VAL=',
          '',
        ].join('\n'),
      ),
      'unit-test',
    );
    expect(valid.APP_SECRET).toBe('plain-value');
    expect(valid.EXPORTED_KEY).toBe('double\nquoted');
    expect(valid.MULTI_DOUBLE).toBe('line one\nline two');
    expect(valid.MULTI_SINGLE).toBe('single one\nsingle two');
    expect(valid.EMPTY_VAL).toBe('');

    const canary = 'TOP_SECRET_CANARY_NEVER_LEAK_9911';
    const expectRefusedWithoutCanary = (payload: Uint8Array, pattern: RegExp) => {
      let caught: unknown;
      try {
        validatePrivateRuntimeEnvironmentContent(payload, 'unit-test');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const text = String(caught);
      expect(text).toMatch(pattern);
      expect(text).not.toContain(canary);
    };

    // Bare CR line break injection (dotenv@18 normalizes \r to \n)
    expectRefusedWithoutCanary(
      encoder.encode(`# comment\rGARBAGE_${canary}\rAPP_SECRET=ok\n`),
      /environment-content-syntax-error: unit-test line 2/,
    );

    // Unicode line separators U+2028 / U+2029 (dotenv@18 treats as line breaks)
    expectRefusedWithoutCanary(
      encoder.encode(`# comment\u2028GARBAGE_${canary}\u2028APP_SECRET=ok\n`),
      /environment-content-invalid-encoding: unit-test contains unsupported Unicode line separator/,
    );
    expectRefusedWithoutCanary(
      encoder.encode(`# comment\u2029GARBAGE_${canary}\u2029APP_SECRET=ok\n`),
      /environment-content-invalid-encoding: unit-test contains unsupported Unicode line separator/,
    );

    // Valid backslash-terminated quoted values match dotenv.parse 100%
    const backslashPayload = [
      'REGEX="foo\\\\"',
      'REGEX_COMMENT="foo\\\\" # comment',
      'ESCAPED_INNER="foo\\\\\\"bar"',
      "PASS='mysecret\\'",
      "PASS_DOUBLE='mysecret\\\\'",
      'BACK=`mysecret\\`',
      '',
    ].join('\n');
    const parsedBackslashes = validatePrivateRuntimeEnvironmentContent(
      encoder.encode(backslashPayload),
      'unit-test',
    );
    expect(parsedBackslashes).toEqual(parseDotenv(backslashPayload));
    expect(parsedBackslashes.REGEX).toBe('foo\\\\');
    expect(parsedBackslashes.PASS).toBe('mysecret\\');
    expect(parsedBackslashes.BACK).toBe('mysecret\\');

    /*
     * A backslash before the closing quote: dotenv closes the value there and keeps the backslash,
     * in every kind of quote. What it reads is what is accepted.
     */
    const escapedQuotePayload = [
      'ODD_BACKSLASH="abc\\"',
      "APOSTROPHE='it\\'s'",
      'BACKTICK=`a\\`b`',
      'COLON_IN_VALUE="a: b"',
      'EXPORTED=1',
      'export WITH_EXPORT="x y" # comment',
      'EMPTY=',
      'SPACED = padded value   ',
      'MULTILINE="first',
      'second"',
      '',
    ].join('\n');
    const parsedEscapedQuotes = validatePrivateRuntimeEnvironmentContent(
      encoder.encode(escapedQuotePayload),
      'unit-test',
    );
    expect(parsedEscapedQuotes).toEqual(parseDotenv(escapedQuotePayload));
    expect(parsedEscapedQuotes.ODD_BACKSLASH).toBe('abc\\');
    expect(parsedEscapedQuotes.APOSTROPHE).toBe("it\\'s");
    expect(Object.keys(parsedEscapedQuotes)).toHaveLength(9);

    // A quote that is never closed is refused without leaking canary: dotenv would read the quote character into the value.
    expectRefusedWithoutCanary(
      encoder.encode(`APP_SECRET="${canary}\nNEXT=1\n`),
      /environment-content-syntax-error: unit-test line 1 has an unterminated quoted value/,
    );
    // A name a process environment cannot carry, and the colon form dotenv also reads.
    expectRefusedWithoutCanary(
      encoder.encode(`my.key=${canary}\n`),
      /environment-content-syntax-error: unit-test line 1 is not a valid assignment/,
    );
    expectRefusedWithoutCanary(
      encoder.encode(`APP_SECRET: ${canary}\n`),
      /environment-content-syntax-error: unit-test line 1 is not a valid assignment/,
    );

    // Unexpected trailing characters after an escaped-backslash double quote are refused
    expectRefusedWithoutCanary(
      encoder.encode(`APP_SECRET="${canary}\\\\" trailing`),
      /environment-content-syntax-error: unit-test line 1/,
    );

    expectRefusedWithoutCanary(
      encoder.encode(`APP_SECRET=${canary}\nnot_a_valid_line_${canary}\n`),
      /environment-content-syntax-error: unit-test line 2/,
    );

    expectRefusedWithoutCanary(
      encoder.encode(`APP_SECRET="unterminated_${canary}`),
      /environment-content-syntax-error: unit-test line 1/,
    );

    expectRefusedWithoutCanary(
      encoder.encode(`DEVKIT_APPLICATION_ACTIVATION_CONTEXT=${canary}\n`),
      /environment-content-reserved-name.*DEVKIT_APPLICATION_ACTIVATION_CONTEXT/,
    );

    expectRefusedWithoutCanary(
      new Uint8Array([65, 61, 0, 66]),
      /environment-content-invalid-encoding.*NUL/,
    );

    expectRefusedWithoutCanary(
      new Uint8Array([0xff, 0xfe]),
      /environment-content-invalid-encoding.*UTF-8/,
    );

    const oversized = new Uint8Array(PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES + 1).fill(65);
    expectRefusedWithoutCanary(oversized, /environment-content-too-large/);
  });

  test('readBoundedEnvironmentStdin refuses TTY and oversized streams', async () => {
    const ttyStream = {
      isTTY: true,
      async *[Symbol.asyncIterator]() {
        yield encoder.encode('A=1\n');
      },
    };
    await expect(readBoundedEnvironmentStdin(ttyStream)).rejects.toThrow(
      /environment-stdin-tty-refused/,
    );

    const bigStream = {
      isTTY: false,
      async *[Symbol.asyncIterator]() {
        yield new Uint8Array(PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES);
        yield new Uint8Array(1);
      },
    };
    await expect(readBoundedEnvironmentStdin(bigStream)).rejects.toThrow(
      /environment-stdin-too-large/,
    );
  });

  test('assertDeploymentInstallEnvironmentPath refuses symlinks, world-writable dirs and mismatched paths', async () => {
    const dir = await tempRoot('env-path-guard-');
    const realSub = path.join(dir, 'real');
    const linkSub = path.join(dir, 'link-dir');
    const worldDir = path.join(dir, 'world');
    await mkdirExactMode(realSub, { mode: 0o750, recursive: false });
    await symlink(realSub, linkSub);
    await mkdirExactMode(worldDir, { mode: 0o750, recursive: false });
    await chmod(worldDir, 0o777);

    const declared = path.join(realSub, 'app.env');
    await expect(
      assertDeploymentInstallEnvironmentPath({
        targetPath: path.join(realSub, 'other.env'),
        declaredPath: declared,
      }),
    ).rejects.toThrow(/deployment-install-environment-path-mismatch/);

    const symlinkTarget = path.join(realSub, 'sym.env');
    await writeFileExactMode(declared, 'A=1\n', { mode: 0o600 });
    await symlink(declared, symlinkTarget);
    await expect(
      assertDeploymentInstallEnvironmentPath({
        targetPath: symlinkTarget,
        declaredPath: symlinkTarget,
      }),
    ).rejects.toThrow(/deployment-install-environment-path-symlink/);

    const underLinkedParent = path.join(linkSub, 'app.env');
    await expect(
      assertDeploymentInstallEnvironmentPath({
        targetPath: underLinkedParent,
        declaredPath: underLinkedParent,
      }),
    ).rejects.toThrow(/deployment-install-environment-path-not-canonical/);

    const underWorldWritable = path.join(worldDir, 'app.env');
    await expect(
      assertDeploymentInstallEnvironmentPath({
        targetPath: underWorldWritable,
        declaredPath: underWorldWritable,
      }),
    ).rejects.toThrow(/deployment-install-environment-parent-world-writable/);

    /* Missing nested directories under a canonical parent are accepted, and under a symlink refused. */
    const nestedReal = path.join(realSub, 'missing', 'nested', 'app.env');
    await assertDeploymentInstallEnvironmentPath({
      targetPath: nestedReal,
      declaredPath: nestedReal,
    });
    const nestedLinked = path.join(linkSub, 'missing', 'nested', 'app.env');
    await expect(
      assertDeploymentInstallEnvironmentPath({
        targetPath: nestedLinked,
        declaredPath: nestedLinked,
      }),
    ).rejects.toThrow(/deployment-install-environment-path-not-canonical/);
  });

  test('assertDeploymentInstallEnvironmentPath propagates EACCES rather than treating an unreadable ancestor as missing', async () => {
    const modulePath = path.resolve(
      import.meta.dir,
      '../src/deployment/install-environment.ts',
    );
    const result = await runUnprivileged(`
      import { chmod, mkdir } from 'node:fs/promises';
      import path from 'node:path';
      import { assertDeploymentInstallEnvironmentPath } from ${JSON.stringify(modulePath)};
      const blocked = path.join(process.cwd(), 'blocked');
      await mkdir(path.join(blocked, 'nested'), { recursive: true });
      await chmod(blocked, 0o000);
      try {
        const target = path.join(blocked, 'nested', 'app.env');
        const outcome = await assertDeploymentInstallEnvironmentPath({
          targetPath: target,
          declaredPath: target,
        }).then(
          () => ({ ok: true }),
          (error) => ({ ok: false, code: error?.code ?? null }),
        );
        console.log(JSON.stringify(outcome));
      } finally {
        await chmod(blocked, 0o755);
      }
    `);
    expect(result).toEqual({ ok: false, code: 'EACCES' });
  });

  test('provisionDeploymentEnvironment refuses digest mismatch, insecure pre-existing backupDir, and propagates non-missing restore errors', async () => {
    const dir = await tempRoot('env-provision-guard-');
    const envPath = path.join(dir, 'state', 'app.env');
    const payload = encoder.encode('APP_SECRET=alpha\n');

    // Digest mismatch refused before touching disk
    await expect(
      provisionDeploymentEnvironment({
        runtimeRoot: dir,
        targetPath: envPath,
        declaredPath: envPath,
        bytes: payload,
        expectedSha256: sha256Hex('different'),
        invocationId: 'inv-1',
      }),
    ).rejects.toThrow(/deployment-install-environment-digest-mismatch/);
    expect(await lstatOrNull(envPath)).toBeNull();

    // Pre-existing 0o777 backupDir is refused before writing backup or overwriting target
    await mkdirExactMode(path.dirname(envPath), { mode: 0o750, recursive: true });
    await writeFileExactMode(envPath, 'APP_SECRET=prior\n', { mode: 0o600 });
    const priorDigest = await fileSha256(envPath);
    const backupDir = path.join(dir, 'state', 'runtime', 'environment-backups');
    await mkdirExactMode(backupDir, { mode: 0o700, recursive: true });
    await chmod(backupDir, 0o777);

    await expect(
      provisionDeploymentEnvironment({
        runtimeRoot: dir,
        targetPath: envPath,
        declaredPath: envPath,
        bytes: payload,
        expectedSha256: sha256Hex(payload),
        invocationId: 'inv-2',
      }),
    ).rejects.toThrow(/deployment-install-environment-backup-dir-mode-invalid/);
    expect(await fileSha256(envPath)).toBe(priorDigest);

    // restore() propagates non-ENOENT unlink failures (EISDIR when target becomes a directory)
    const freshRoot = await tempRoot('env-restore-err-');
    const freshEnv = path.join(freshRoot, 'state', 'app.env');
    const provisioned = await provisionDeploymentEnvironment({
      runtimeRoot: freshRoot,
      targetPath: freshEnv,
      declaredPath: freshEnv,
      bytes: payload,
      expectedSha256: sha256Hex(payload),
      invocationId: 'inv-3',
    });
    expect(provisioned.hadPrior).toBe(false);
    await rm(freshEnv);
    await mkdir(freshEnv);
    await expect(provisioned.restore()).rejects.toThrow();
    await rm(freshEnv, { recursive: true });
  });
});

describe('confirmed installation drift guard', () => {
  test('runConfirmedInstallation and runInstallRunner refuse plan-changed without writing env-file or backups', async () => {
    const node = await createEnvInstallFixture();
    const release = await node.releaseFixture('1.0.0');
    const preview = await node.invoke('plan');
    if (preview.result.status !== 'planned') throw new Error(preview.stderr);
    const { plan } = preview.result;

    const { config } = node;
    const previousNodeRoot = Bun.env.DEVKIT_NODE_ROOT;
    const previousRefuse = Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT;
    Bun.env.DEVKIT_NODE_ROOT = node.nodeRoot;
    Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = '1';
    try {
      const target = await readInstallTarget({
        project: config.project,
        deployment: envInstallDeployment,
        nodeId: envInstallNodeId,
      });
      const { runnerSha256 } = await assertReleaseConfigurationCommitted({
        runner: config,
        sha: release.sha,
      });
      if (!runnerSha256) throw new Error('runner sha missing');

      const envBytes = encoder.encode('APP_SECRET=DRIFT_GUARD_CANARY_4242\n');
      const boundProject = { ...config.project, runtimeRoot: node.runtimeRoot };
      const options = ReleaseOptionsSchema.parse({
        command: 'auto',
        sha: release.sha,
        project: boundProject,
        runnerSha256,
        plan: plan.actions.releasePlan,
        buildDataRoot: node.buildDataRoot,
        releaseArtifact: release.artifactRoot,
        deploymentInstall: {
          plan,
          publication: release.publication,
          projectDigest: installationProjectDigest(config.project),
          nodeDigest: canonicalDigest(target),
          environmentProvision: {
            targetPath: node.environmentFile,
            contentSha256: sha256Hex(envBytes),
          },
        },
        nodeStateRoot: target.profile.stateRoot,
        nodeProfileFile: target.profileFile,
      });

      // Introduce node-profile drift after plan confirmation
      await Bun.write(
        node.profileFile,
        JSON.stringify({ ...node.profile, environment: 'recovery' }),
      );

      let runCalled = false;
      await expect(
        runConfirmedInstallation(
          options,
          async () => {
            runCalled = true;
          },
          envBytes,
        ),
      ).rejects.toThrow(/deployment-install-plan-changed/);
      expect(runCalled).toBe(false);
      expect(await lstatOrNull(node.environmentFile)).toBeNull();
      expect(await lstatOrNull(node.backupDir)).toBeNull();

      // Verify runInstallRunner maps the runner's refusal to DeploymentInstallPlanChanged
      const runnerRoot = await tempRoot('env-runner-drift-');
      await buildInstallRunner(
        { ...config, project: boundProject, artifactRoot: runnerRoot },
        release.sha,
        runnerSha256,
      );
      let runnerError: unknown;
      try {
        await runInstallRunner({
          projectRoot: node.publisherRoot,
          runnerRoot,
          options: {
            ...options,
            releaseArtifact: release.artifactRoot,
            invocationId: '11111111-1111-4111-8111-111111111111',
          },
          environmentBytes: envBytes,
        });
      } catch (error) {
        runnerError = error;
      }
      expect(runnerError).toBeInstanceOf(DeploymentInstallPlanChanged);
      expect(await lstatOrNull(node.environmentFile)).toBeNull();
      expect(await lstatOrNull(node.backupDir)).toBeNull();
    } finally {
      if (previousNodeRoot === undefined) delete Bun.env.DEVKIT_NODE_ROOT;
      else Bun.env.DEVKIT_NODE_ROOT = previousNodeRoot;
      if (previousRefuse === undefined) delete Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT;
      else Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = previousRefuse;
    }
  }, 60_000);

  test('post-publication finalisation failure preserves provisioned .env while pre-publication failure still restores it', async () => {
    const setupOptions = async (
      node: Awaited<ReturnType<typeof createEnvInstallFixture>>,
      envBytes: Uint8Array,
    ) => {
      const release = await node.releaseFixture('1.0.0');
      const preview = await node.invoke('plan');
      if (preview.result.status !== 'planned') throw new Error(preview.stderr);
      const { plan } = preview.result;
      const target = await readInstallTarget({
        project: node.config.project,
        deployment: envInstallDeployment,
        nodeId: envInstallNodeId,
      });
      const { runnerSha256 } = await assertReleaseConfigurationCommitted({
        runner: node.config,
        sha: release.sha,
      });
      if (!runnerSha256) throw new Error('runner sha missing');
      const boundProject = { ...node.config.project, runtimeRoot: node.runtimeRoot };
      const options = ReleaseOptionsSchema.parse({
        command: 'auto',
        sha: release.sha,
        project: boundProject,
        runnerSha256,
        plan: plan.actions.releasePlan,
        buildDataRoot: node.buildDataRoot,
        releaseArtifact: release.artifactRoot,
        deploymentInstall: {
          plan,
          publication: release.publication,
          projectDigest: installationProjectDigest(boundProject),
          nodeDigest: canonicalDigest(target),
          environmentProvision: {
            targetPath: node.environmentFile,
            contentSha256: sha256Hex(envBytes),
          },
        },
        nodeStateRoot: target.profile.stateRoot,
        nodeProfileFile: target.profileFile,
      });
      return { options, plan, release };
    };

    const withNodeEnv = async (
      node: Awaited<ReturnType<typeof createEnvInstallFixture>>,
      action: () => Promise<void>,
    ) => {
      const previousNodeRoot = Bun.env.DEVKIT_NODE_ROOT;
      const previousRefuse = Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT;
      Bun.env.DEVKIT_NODE_ROOT = node.nodeRoot;
      Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = '1';
      try {
        await action();
      } finally {
        if (previousNodeRoot === undefined) delete Bun.env.DEVKIT_NODE_ROOT;
        else Bun.env.DEVKIT_NODE_ROOT = previousNodeRoot;
        if (previousRefuse === undefined) delete Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT;
        else Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = previousRefuse;
      }
    };

    // Case A: post-publication failure on fresh install preserves newly provisioned .env
    const freshNode = await createEnvInstallFixture();
    await withNodeEnv(freshNode, async () => {
      const appliedText = 'APP_SECRET=PUBLISHED_FRESH_SECRET_1122\n';
      const appliedBytes = encoder.encode(appliedText);
      const { options, plan, release } = await setupOptions(freshNode, appliedBytes);
      await expect(
        runConfirmedInstallation(
          options,
          async () => {
            await writeActiveRuntimeManifestSetUnderLock(freshNode.runtimeRoot, {
              schema: 'active-runtime-manifest-set/v1',
              manifests: [
                {
                  identity: plan.deployment,
                  releaseSha: release.sha,
                  manifestSha256: 'a'.repeat(64),
                  activatedAt: new Date().toISOString(),
                  activationSet: null,
                  rollbackReleaseSha: null,
                },
              ],
              transitions: [],
            });
            throw new Error('simulated post-publication receipt failure');
          },
          appliedBytes,
        ),
      ).rejects.toThrow('simulated post-publication receipt failure');
      expect(await readFile(freshNode.environmentFile, 'utf8')).toBe(appliedText);
      expect((await stat(freshNode.environmentFile)).mode & 0o777).toBe(0o600);
    });

    // Case B: post-publication failure with pre-existing .env preserves newly provisioned .env
    const priorNode = await createEnvInstallFixture();
    await withNodeEnv(priorNode, async () => {
      const priorText = 'APP_SECRET=OLD_BEFORE_PUBLISH_3344\n';
      const nextText = 'APP_SECRET=NEW_AFTER_PUBLISH_5566\n';
      const nextBytes = encoder.encode(nextText);
      await mkdirExactMode(path.dirname(priorNode.environmentFile), {
        mode: 0o750,
        recursive: true,
      });
      await writeFileExactMode(priorNode.environmentFile, priorText, { mode: 0o600 });
      const { options, plan, release } = await setupOptions(priorNode, nextBytes);
      await expect(
        runConfirmedInstallation(
          options,
          async () => {
            await writeActiveRuntimeManifestSetUnderLock(priorNode.runtimeRoot, {
              schema: 'active-runtime-manifest-set/v1',
              manifests: [
                {
                  identity: plan.deployment,
                  releaseSha: release.sha,
                  manifestSha256: 'b'.repeat(64),
                  activatedAt: new Date().toISOString(),
                  activationSet: null,
                  rollbackReleaseSha: null,
                },
              ],
              transitions: [],
            });
            throw new Error('simulated post-publication stage-log failure');
          },
          nextBytes,
        ),
      ).rejects.toThrow('simulated post-publication stage-log failure');
      expect(await readFile(priorNode.environmentFile, 'utf8')).toBe(nextText);
    });

    // Negative control: pre-publication failure still restores the prior .env
    const prePubNode = await createEnvInstallFixture();
    await withNodeEnv(prePubNode, async () => {
      const priorText = 'APP_SECRET=PRIOR_MUST_RESTORE_7788\n';
      const nextText = 'APP_SECRET=UNPUBLISHED_MUST_ROLLBACK_9900\n';
      const nextBytes = encoder.encode(nextText);
      await mkdirExactMode(path.dirname(prePubNode.environmentFile), {
        mode: 0o750,
        recursive: true,
      });
      await writeFileExactMode(prePubNode.environmentFile, priorText, { mode: 0o600 });
      const { options } = await setupOptions(prePubNode, nextBytes);
      await expect(
        runConfirmedInstallation(
          options,
          async () => {
            throw new Error('simulated pre-publication failure');
          },
          nextBytes,
        ),
      ).rejects.toThrow('simulated pre-publication failure');
      expect(await readFile(prePubNode.environmentFile, 'utf8')).toBe(priorText);
    });
  }, 120_000);

  test('runReleaseCommand closes lifecycleBinding when reading deployment-install environment stdin fails', async () => {
    const node = await createEnvInstallFixture();
    const release = await node.releaseFixture('1.0.0');
    const preview = await node.invoke('plan');
    if (preview.result.status !== 'planned') throw new Error(preview.stderr);
    const { plan } = preview.result;

    const socketDir = await tempRoot.shortRoot('lc-stdin-');
    const socketPath = path.join(socketDir, 'wire.sock');

    const previousNodeRoot = Bun.env.DEVKIT_NODE_ROOT;
    const previousRefuse = Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT;
    Bun.env.DEVKIT_NODE_ROOT = node.nodeRoot;
    Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = '1';
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
    const originalFactory = lifecycleNotifierModule.createNodeReleaseLifecycleBinding;
    let closeCount = 0;
    let capturedNotifier: ReturnType<typeof originalFactory>['notifier'];
    const bindingSpy = spyOn(
      lifecycleNotifierModule,
      'createNodeReleaseLifecycleBinding',
    ).mockImplementation((profile) => {
      const binding = originalFactory(profile);
      capturedNotifier = binding.notifier;
      return {
        ...binding,
        close: async () => {
          closeCount += 1;
          await binding.close();
        },
      };
    });
    try {
      await Bun.write(
        node.profileFile,
        JSON.stringify({
          ...node.profile,
          releaseLifecycleTopic: 'releases',
          releaseLifecycleTransport: {
            kind: 'stitchwire-events/v1',
            socketPath,
            timeoutMs: 2_000,
            maxConcurrentNotifications: 4,
          },
        }),
      );
      const target = await readInstallTarget({
        project: node.config.project,
        deployment: envInstallDeployment,
        nodeId: envInstallNodeId,
      });
      const { runnerSha256 } = await assertReleaseConfigurationCommitted({
        runner: node.config,
        sha: release.sha,
      });
      if (!runnerSha256) throw new Error('runner sha missing');

      const installFile = path.join(socketDir, 'install.json');
      await Bun.write(
        installFile,
        JSON.stringify({
          plan,
          publication: release.publication,
          projectDigest: installationProjectDigest({
            ...node.config.project,
            runtimeRoot: node.runtimeRoot,
          }),
          nodeDigest: canonicalDigest(target),
          environmentProvision: {
            targetPath: node.environmentFile,
            contentSha256: sha256Hex('APP_SECRET=x\n'),
          },
        }),
      );

      const failingStdin = {
        isTTY: false,
        async *[Symbol.asyncIterator]() {
          yield new Uint8Array(PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES + 1);
        },
      };
      Object.defineProperty(process, 'stdin', {
        value: failingStdin,
        configurable: true,
        writable: true,
      });

      await expect(
        runReleaseCommand({
          project: { ...node.config.project, runtimeRoot: node.runtimeRoot },
          projectRoot: node.publisherRoot,
          capabilities: {},
          args: [
            'auto',
            '--sha',
            release.sha,
            '--runner-sha256',
            runnerSha256,
            '--release-artifact',
            release.artifactRoot,
            '--node-state-root',
            target.profile.stateRoot,
            '--node-profile-file',
            node.profileFile,
            '--deployment-install-file',
            installFile,
          ],
        }),
      ).rejects.toThrow(/environment-stdin-too-large/);

      expect(closeCount).toBe(1);
      expect(capturedNotifier).toBeDefined();
      await expect(
        capturedNotifier?.({
          schema: 'release-lifecycle-change/v1',
          topic: 'releases',
          identity: {
            schemaVersion: 1,
            projectId: node.config.project.id,
            deploymentId: envInstallDeployment.deploymentId,
            environment: envInstallDeployment.environment,
          },
          invocationId: '11111111-1111-4111-8111-111111111111',
          attemptId: null,
          sha: release.sha,
          state: 'running',
          stage: null,
          transitionOrdinal: 0,
          occurredAt: new Date().toISOString(),
          ownerCursor: 'v1-00000000000000000000',
        }),
      ).rejects.toThrow('Node lifecycle transport is closed');
    } finally {
      bindingSpy.mockRestore();
      if (stdinDescriptor) Object.defineProperty(process, 'stdin', stdinDescriptor);
      if (previousNodeRoot === undefined) delete Bun.env.DEVKIT_NODE_ROOT;
      else Bun.env.DEVKIT_NODE_ROOT = previousNodeRoot;
      if (previousRefuse === undefined) delete Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT;
      else Bun.env.DEVKIT_REFUSE_REAL_NODE_ROOT = previousRefuse;
    }
  }, 60_000);
});
