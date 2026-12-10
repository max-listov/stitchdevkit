import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { deploymentBindingRelativePath } from '../src/node/policy/deployment-binding-contract.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

/*
 * The whole path of a declaration that names no machine, on one machine that is both the release
 * machine and the node (the way a release from a checkout to its own node lives):
 *
 *   explain → check → gate --local      the repository half, with no binding at all
 *   deploy                              refused by name, with the bind command
 *   bind production --node <alias>      the alias the machine reaches itself by, named explicitly
 *   explain --node → deploy             the node is asked over the release's SSH, then released
 *
 * The node is the loopback host: its profile under a scratch root places the deployment, its `apps`
 * answers `deployment-facts`, and the release runs through the real launcher and engine. SSH is the
 * fixture's stand-in, which runs the remote command here; a wrapper in front of it records what the
 * release machine asked.
 */

const ADMITTED = 'DEVKIT_RUNNER_ADMITTED';

async function releaseMachine() {
  const host = await createLoopbackDeployFixture({ supervisedProcesses: false });
  /* The fixture binds the deployment for the tests that start at deploy; this one binds it itself. */
  const binding = path.join(
    nodePolicyDirectory(host.nodeRoot),
    deploymentBindingRelativePath({ project: 'loopback', environment: 'production' }),
  );
  await rm(binding);
  const calls = path.join(host.root, 'ssh-calls');
  const front = path.join(host.root, 'ssh-front');
  await mkdir(front);
  await writeFileExactMode(
    path.join(front, 'ssh'),
    `#!/usr/bin/env bash\nprintf '%s\\n' "\${!#}" >> ${JSON.stringify(calls)}\nexec ${JSON.stringify(host.executables.ssh)} "$@"\n`,
    { mode: 0o755 },
  );
  const resultFile = path.join(host.root, 'deploy-result.json');
  const cli = path.join(host.root, 'release.ts');
  /* The project the runner imports is the repository half: it names no host, root or file. */
  await writeFile(
    cli,
    `import { defineReleaseDeployConfig, runReleaseProjectCommand } from ${JSON.stringify(Bun.resolveSync('stitchdevkit/release', import.meta.dir))};
import { project } from ${JSON.stringify(path.join(host.projectRoot, 'scripts/project.ts'))};
const releaseDeployConfig = defineReleaseDeployConfig({ ...${JSON.stringify({ ...host.config, project: undefined })}, project });
await runReleaseProjectCommand({
  declaration: {
    releaseDeployConfig,
    deployObserver: { terminal: async (result) => { await Bun.write(${JSON.stringify(resultFile)}, JSON.stringify(result)); } },
  },
  projectRoot: releaseDeployConfig.projectRoot,
  node: { targetRoot: ${JSON.stringify(host.nodeRoot)} },
  args: Bun.argv.slice(2),
});
`,
  );
  const run = (args: string[]) =>
    runProcess([process.execPath, cli, ...args], host.projectRoot, {
      timeoutMs: 240_000,
      maxOutputBytes: 16 * 1024 * 1024,
      environmentWith: {
        PATH: `${front}${path.delimiter}${path.join(host.root, 'bin')}${path.delimiter}${Bun.env.PATH ?? ''}`,
        HOME: host.root,
        XDG_CONFIG_HOME: path.join(host.root, 'config'),
        /* The test run already holds this node's run place; the child does not queue a second time. */
        [ADMITTED]: '1',
      },
    });
  const asked = async () =>
    (await Bun.file(calls).exists())
      ? (await readFile(calls, 'utf8')).trim().split('\n')
      : [];
  return { host, binding, run, asked, resultFile };
}

function said(result: { stdout: string; stderr: string }): string {
  return `${result.stdout}\n${result.stderr}`;
}

/** A command that must succeed fails the test with its own output, not with an exit code alone. */
function succeeded(result: { exitCode: number; stdout: string; stderr: string }): void {
  if (result.exitCode !== 0) throw new Error(`exit ${result.exitCode}:\n${said(result)}`);
}

describe('a declaration without node facts, released to the node it is bound to', () => {
  test('explain, check and gate --local need no binding; bind names the node; deploy releases under the root the node placed', async () => {
    const { host, binding, run, asked, resultFile } = await releaseMachine();
    const appsRoot = path.join(host.root, 'apps');
    const deploymentRoot = path.join(appsRoot, 'loopback-primary-production');

    /* 1. The repository half: no binding exists, and nothing is asked of any node. */
    const explained = await run(['explain']);
    expect(explained.exitCode).toBe(0);
    const document = JSON.parse(explained.stdout);
    for (const field of ['sshHost', 'repositoryRoot', 'runtimeRoot', 'environmentFile'])
      expect(Object.hasOwn(document, field)).toBe(false);
    expect(document.nodeFacts).toMatchObject({
      resolvedOn: 'node',
      ask: 'explain --node',
    });
    const checked = await run(['check']);
    succeeded(checked);
    const gated = await run(['gate', '--local']);
    succeeded(gated);
    expect(said(gated)).toContain('service gate');
    expect(await Bun.file(binding).exists()).toBe(false);
    expect(await asked()).toEqual([]);

    /* 2. A command that reaches the node is refused by name, with the command that binds it. */
    const unbound = await run(['deploy', '--direct']);
    expect(unbound.exitCode).not.toBe(0);
    expect(said(unbound)).toContain(
      'deployment-binding-missing: loopback/production is bound to no node on this machine',
    );
    expect(said(unbound)).toContain('devkit bind production --node <ssh alias>');
    expect(await asked()).toEqual([]);

    /* 3. The machine is its own node, and says by which alias it reaches itself. */
    const bound = await run(['bind', 'production', '--node', 'loopback-host']);
    succeeded(bound);
    expect(JSON.parse(await readFile(binding, 'utf8'))).toEqual({
      schema: 'deployment-binding/v1',
      project: 'loopback',
      environment: 'production',
      node: 'loopback-host',
    });

    /* 4. The node answers where the deployment lives, over the release's own SSH. */
    const node = await run(['explain', '--node']);
    succeeded(node);
    expect(JSON.parse(node.stdout).nodeFacts).toMatchObject({
      node: 'loopback-host',
      appsRoot,
      deploymentRoot,
      facts: { repositoryRoot: path.join(deploymentRoot, 'repo.git') },
    });
    expect(await asked()).toEqual([
      "'apps' 'deployment-facts' 'loopback' 'primary' 'production' '--environmentLink' '.env' '--json'",
    ]);

    /* 5. The release itself, to the end, under the root the node's profile placed. */
    const deployed = await run(['deploy', '--direct']);
    succeeded(deployed);
    expect(JSON.parse(await readFile(resultFile, 'utf8'))).toMatchObject({
      command: 'deploy',
      status: 'succeeded',
      sha: host.sha,
      transport: 'direct',
    });
    expect(
      JSON.parse(
        await readFile(
          path.join(deploymentRoot, 'state/runtime/receipts', `${host.sha}.json`),
          'utf8',
        ),
      ).sha,
    ).toBe(host.sha);
    expect(
      (await readFile(path.join(deploymentRoot, 'current/build-output'), 'utf8')).trim(),
    ).toBe('built');
    /* The release machine asked the node once more before it released, by the bound alias. */
    expect(
      (await asked()).filter((call) => call.includes('deployment-facts')),
    ).toHaveLength(2);
    /* Its evidence came back as the node's versioned answer; nothing read a node file by path. */
    const calls = await asked();
    expect(calls.filter((call) => /(^|[\s;&|])'?cat'?\s/.test(call))).toEqual([]);
    expect(
      calls.some((call) => call.includes("'apps' 'deployment-evidence' 'loopback'")),
    ).toBe(true);
  }, 600_000);
});
