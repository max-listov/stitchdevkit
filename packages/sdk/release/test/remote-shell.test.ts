import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { shellQuote } from '../../src/shell-quote.ts';
import type { ReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { buildRemoteShellCommand } from '../src/transports/remote-shell.ts';
import {
  resolveActiveProductionSha,
  resolveLocalProductionIdentity,
  resolveProductionIdentity,
} from '../src/transports/repository.ts';
import { targetSsh } from '../src/transports/target-ssh.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/**
 * OpenSSH joins every argv element after the host with single spaces and lets
 * the remote login shell parse the result. This deployment-in reproduces exactly
 * that, so a delivery defect surfaces here instead of on production.
 */
async function createOpenSshDeploymentIn(root: string): Promise<void> {
  const executable = path.join(root, 'ssh');
  await writeFile(executable, openSshStandIn('shift\nexec /usr/bin/bash -c "$*"'));
  await chmod(executable, 0o755);
}

/** Run one argv through the deployment-in and report what the remote shell saw. */
async function deliverThroughOpenSsh(
  root: string,
  remoteCommand: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const remote = await targetSsh({
    ssh: path.join(root, 'ssh'),
    target: { sshHost: 'host' },
    remote: remoteCommand,
  });
  const { exitCode, stdout, stderr } = await runProcess(
    [remote.command, ...remote.args],
    root,
    { exact: true },
  );
  return { exitCode, stdout, stderr };
}

describe('remote shell argument delivery', () => {
  test('every argument survives the remote shell as one word', async () => {
    const root = await tempRoot('devkit-remote-shell-');
    await createOpenSshDeploymentIn(root);
    const printer = path.join(root, 'print-argv');
    await writeFile(printer, '#!/usr/bin/bash\nprintf "%s\\n" "$@"\n');
    await chmod(printer, 0o755);

    const argv = [
      printer,
      'release-current',
      '/srv/app with space/current',
      "it's quoted",
      'semi;colon && chain',
      '$HOME and `backticks`',
      '*glob?',
      'trailing newline\n',
    ];
    const delivered = await deliverThroughOpenSsh(root, buildRemoteShellCommand(argv));

    expect(delivered.stderr).toBe('');
    expect(delivered.exitCode).toBe(0);
    expect(delivered.stdout).toBe(`${argv.slice(1).join('\n')}\n`);
  });

  test('an unquoted join is what the remote shell rejects', async () => {
    const root = await tempRoot('devkit-remote-shell-');
    await createOpenSshDeploymentIn(root);

    const argv = [
      'bash',
      '-c',
      'target="$1"; if [ -L "$target" ]; then readlink -f "$target"; fi',
      'release-current',
      '/srv/app/current',
    ];
    const unquoted = await deliverThroughOpenSsh(root, argv.join(' '));
    expect(unquoted.exitCode).not.toBe(0);
    expect(unquoted.stderr).toContain('syntax error');

    const quoted = await deliverThroughOpenSsh(root, buildRemoteShellCommand(argv));
    expect(quoted.exitCode).toBe(0);
    expect(quoted.stderr).toBe('');
  });

  test('quoting refuses an empty command and neutralizes a single quote', () => {
    expect(shellQuote('plain')).toBe("'plain'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(buildRemoteShellCommand(['a', 'b c'])).toBe("'a' 'b c'");
    expect(() => buildRemoteShellCommand([])).toThrow(
      'Remote shell command requires at least one argument',
    );
  });
});

describe('production identity over ssh', () => {
  async function createConfig(
    runtimeRootName: string,
  ): Promise<{ config: ReleaseDeployConfig; runtimeRoot: string }> {
    const fixture = await createReleaseFixture();
    const runtimeRoot = path.join(fixture.root, runtimeRootName);
    await mkdir(runtimeRoot, { recursive: true });
    return {
      runtimeRoot,
      config: {
        project: { ...fixture.project, runtimeRoot },
        projectRoot: fixture.publisherRoot,
        artifactRoot: path.join(fixture.root, 'artifacts'),
        runnerEntrypoint: path.join(fixture.publisherRoot, 'scripts/build.ts'),
      },
    };
  }

  test('reads the active release through a path a shell would mangle', async () => {
    const deploymentIn = await tempRoot('devkit-remote-shell-');
    await createOpenSshDeploymentIn(deploymentIn);
    const { config, runtimeRoot } = await createConfig("runtime dir it's $HOME");

    const sha = 'b'.repeat(40);
    const release = path.join(runtimeRoot, 'releases', sha);
    await mkdir(release, { recursive: true });
    await symlink(release, path.join(runtimeRoot, 'current'));

    const active = await resolveActiveProductionSha(
      config,
      path.join(deploymentIn, 'ssh'),
    );
    expect(active).toBe(sha);
  });

  test('reports empty production as no active release', async () => {
    const deploymentIn = await tempRoot('devkit-remote-shell-');
    await createOpenSshDeploymentIn(deploymentIn);
    const { config } = await createConfig('runtime empty');

    const active = await resolveActiveProductionSha(
      config,
      path.join(deploymentIn, 'ssh'),
    );
    expect(active).toBeNull();
  });

  test('legacy and damaged metadata cannot prove composition but keep their exact recovery pointer', async () => {
    const deploymentIn = await tempRoot('devkit-remote-shell-');
    await createOpenSshDeploymentIn(deploymentIn);
    const { config, runtimeRoot } = await createConfig('legacy recovery');
    const sha = 'b'.repeat(40);
    const release = path.join(runtimeRoot, 'releases', sha);
    await mkdir(release, { recursive: true });
    await symlink(release, path.join(runtimeRoot, 'current'));
    const file = path.join(release, '.release.json');
    for (const bytes of [
      JSON.stringify({ sha }),
      JSON.stringify({ sha, processActivationIntent: { pending: true } }),
      JSON.stringify({ sha, processActivation: { bindings: { api: null } } }),
      '{bad json',
    ]) {
      await writeFile(file, bytes);
      expect(
        await resolveActiveProductionSha(config, path.join(deploymentIn, 'ssh')),
      ).toBe(sha);
      await expect(
        resolveProductionIdentity(config, path.join(deploymentIn, 'ssh')),
      ).rejects.toThrow();
      await expect(resolveLocalProductionIdentity(config)).rejects.toThrow();
      expect(await Bun.file(file).text()).toBe(bytes);
    }
  });

  test('refuses to guess when current is not a symlink', async () => {
    const deploymentIn = await tempRoot('devkit-remote-shell-');
    await createOpenSshDeploymentIn(deploymentIn);
    const { config, runtimeRoot } = await createConfig('runtime occupied');
    await writeFile(path.join(runtimeRoot, 'current'), 'not a symlink\n');

    // Anchored: a mangled command line also mentions the guard, because the
    // shell echoes the whole line back in its syntax error.
    await expect(
      resolveActiveProductionSha(config, path.join(deploymentIn, 'ssh')),
    ).rejects.toThrow(
      /^Production release identity is unavailable: current exists but is not a symlink$/,
    );
  });
});
