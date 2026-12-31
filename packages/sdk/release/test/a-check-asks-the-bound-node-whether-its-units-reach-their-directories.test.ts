import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { thisAccountName } from '../../src/this-account.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import { resolveReleaseObservationIdentity } from '../src/contract/observation.ts';
import { SystemdManagedPolicySchema } from '../src/contract/systemd-policy.ts';
import {
  type DeploymentDirectoriesRead,
  readThisNodeDeploymentDirectories,
} from '../src/deployment/deployment-directories.ts';
import { nodePolicyDirectory } from '../src/deployment/node-facts.ts';
import { deploymentBindingRelativePath } from '../src/node/policy/deployment-binding-contract.ts';
import {
  type AskNodeDirectories,
  checkNodeDirectories,
} from '../src/release/check-node-directories.ts';
import { askDeploymentNode, NodeUnanswered } from '../src/transports/node-ask.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * The release refuses a unit that cannot enter its node directory at admission, on the node, after
 * the tag is published. `devkit check` runs where the operator stands, so it asks the node the
 * deployment is bound to for the facts and judges them with the release's own judgement.
 */

const tempRoot = temporaryRoots();
const APPS_CLI = path.resolve(import.meta.dir, '../src/apps/cli.ts');

const POLICY = SystemdManagedPolicySchema.parse({
  memoryHigh: 'memory-max',
  memorySwap: 'disabled',
  tasksMax: 64,
  oomPolicy: 'stop',
  killMode: 'mixed',
  restart: { condition: 'on-failure', delayMs: 1_000 },
});

async function botProject(user = 'root') {
  const fixture = await createReleaseFixture();
  return boundReleaseProject({
    ...fixture.project,
    deployment: { deploymentId: 'primary', environment: 'production' },
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
    processSupervisor: createSystemdSupervisor({
      processes: {
        'fixture-bot': {
          unit: 'fixture-bot.service',
          boot: {
            launcher: '/usr/bin/bun',
            user,
            group: user,
            policy: POLICY,
            nodeDirectories: ['telegram-bot-api-files'],
            probe: { kind: 'application-state', timeoutMs: 1_000 },
          },
        },
      },
    }),
  });
}

type Project = Awaited<ReturnType<typeof botProject>>;

async function bound(project: Project, node: string): Promise<string> {
  const targetRoot = await tempRoot('devkit-check-binding-');
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity) throw new Error('the fixture declares a deployment');
  const file = path.join(
    nodePolicyDirectory(targetRoot),
    deploymentBindingRelativePath({
      project: identity.projectId,
      environment: identity.environment,
    }),
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      schema: 'deployment-binding/v1',
      project: identity.projectId,
      environment: identity.environment,
      node,
    }),
  );
  return targetRoot;
}

function answering(read: DeploymentDirectoriesRead): {
  ask: AskNodeDirectories;
  asked: Parameters<AskNodeDirectories>[0][];
} {
  const asked: Parameters<AskNodeDirectories>[0][] = [];
  return {
    asked,
    ask: async (input) => {
      asked.push(input);
      return read;
    },
  };
}

const closed: DeploymentDirectoriesRead = {
  schema: 'deployment-directories-read/v1',
  directories: [
    {
      capability: 'telegram-bot-api-files',
      target: '/srv/bot-api/files',
      uid: 101,
      gid: 101,
      mode: 0o700,
    },
  ],
  accounts: [{ user: 'root', group: 'root', uid: 0, gids: [0] }],
};

describe('devkit check asks the bound node whether its units reach their directories', () => {
  test('a directory the unit cannot enter is refused in the words of the admission', async () => {
    const project = await botProject();
    const targetRoot = await bound(project, 'bot-node');
    const node = answering(closed);
    await expect(
      checkNodeDirectories({
        project,
        projectRoot: targetRoot,
        binding: { targetRoot },
        ask: node.ask,
      }),
    ).rejects.toThrow(
      "node-directory-unreachable: fixture-bot cannot use telegram-bot-api-files (/srv/bot-api/files, owner uid 101 gid 101, mode 700): it runs as root (uid 0) and its sandbox empties the capabilities (CapabilityBoundingSet=) root would pass the mode with, and as another account it holds none of rwx; give root the directory through its owner or group, or relax the isolation setting 'capabilities' with its reason",
    );
    expect(node.asked).toMatchObject([
      {
        capabilities: ['telegram-bot-api-files'],
        accounts: [{ user: 'root', group: 'root' }],
        node: { mode: 'ssh', sshHost: 'bot-node' },
      },
    ]);
  });

  test('a directory every unit reaches is said with the node that answered', async () => {
    const project = await botProject();
    const targetRoot = await bound(project, 'bot-node');
    const open = answering({
      ...closed,
      accounts: [{ user: 'root', group: 'root', uid: 0, gids: [0, 101] }],
      directories: closed.directories.map((entry) => ({ ...entry, mode: 0o770 })),
    });
    expect(
      await checkNodeDirectories({
        project,
        projectRoot: targetRoot,
        binding: { targetRoot },
        ask: open.ask,
      }),
    ).toBe(
      '→ node directories: every unit reaches telegram-bot-api-files on node bot-node',
    );
  });

  test('what the check cannot read it says it did not check', async () => {
    const project = await botProject();
    const unbound = await tempRoot('devkit-check-unbound-');
    const nobody = answering(closed);
    expect(
      await checkNodeDirectories({
        project,
        projectRoot: unbound,
        binding: { targetRoot: unbound },
        ask: nobody.ask,
      }),
    ).toContain('→ node directories: not checked; ');
    expect(nobody.asked).toEqual([]);

    const targetRoot = await bound(project, 'old-node');
    const silent: AskNodeDirectories = async () => {
      throw new NodeUnanswered(
        null,
        "old-node did not answer apps deployment-directories (exit 1): unknown command 'deployment-directories'.",
      );
    };
    expect(
      await checkNodeDirectories({
        project,
        projectRoot: targetRoot,
        binding: { targetRoot },
        ask: silent,
      }),
    ).toBe(
      "→ node directories: not checked on node old-node; node-unanswered: old-node did not answer apps deployment-directories (exit 1): unknown command 'deployment-directories'.",
    );

    /* A node that refuses the capability refuses the check, as it would refuse the release. */
    const refusing: AskNodeDirectories = async () => {
      throw new NodeUnanswered(
        'node-directory-absent',
        'old-node did not answer apps deployment-directories (exit 1): node-directory-absent: telegram-bot-api-files (/srv/bot-api/files).',
      );
    };
    await expect(
      checkNodeDirectories({
        project,
        projectRoot: targetRoot,
        binding: { targetRoot },
        ask: refusing,
      }),
    ).rejects.toThrow('node-directory-absent: telegram-bot-api-files');
  });

  test('a project whose units declare no node directory asks nothing', async () => {
    const fixture = await createReleaseFixture();
    const project = boundReleaseProject(fixture.project);
    const nobody = answering(closed);
    expect(
      await checkNodeDirectories({ project, projectRoot: fixture.root, ask: nobody.ask }),
    ).toBeNull();
    expect(nobody.asked).toEqual([]);
  });

  test('the node answers the directory its profile grants and the account it has', async () => {
    const me = { ...userInfo(), username: thisAccountName() };
    const root = await tempRoot('devkit-node-directories-');
    const files = path.join(root, 'files');
    await mkdir(files);
    await chmod(files, 0o750);
    const profileFile = path.join(root, 'profile.json');
    await writeFile(
      profileFile,
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'fixture-node',
        environment: 'production',
        stateRoot: path.join(root, 'state'),
        directories: { 'telegram-bot-api-files': files },
      }),
    );
    const answer = await readThisNodeDeploymentDirectories({
      capabilities: ['telegram-bot-api-files'],
      accounts: [{ user: me.username, group: me.username }],
      profileFile,
    });
    expect(answer.directories).toEqual([
      {
        capability: 'telegram-bot-api-files',
        target: files,
        uid: me.uid,
        gid: me.gid,
        mode: 0o750,
      },
    ]);
    expect(answer.accounts).toMatchObject([
      { user: me.username, group: me.username, uid: me.uid },
    ]);
    expect(answer.accounts[0]?.gids).toContain(me.gid);

    await expect(
      readThisNodeDeploymentDirectories({
        capabilities: ['telegram-bot-api-files'],
        accounts: [],
        profileFile: path.join(root, 'missing-profile.json'),
      }),
    ).rejects.toThrow('node-directory-profile-unavailable');
  });

  test('the node answers it as `apps deployment-directories`, in the form the check asks it', async () => {
    const me = { ...userInfo(), username: thisAccountName() };
    const nodeRoot = await tempRoot('devkit-node-root-');
    const files = path.join(nodeRoot, 'files');
    await mkdir(files);
    await chmod(files, 0o700);
    await mkdir(nodePolicyDirectory(nodeRoot), { recursive: true });
    await writeFile(
      path.join(nodePolicyDirectory(nodeRoot), 'profile.json'),
      JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'directories-node',
        environment: 'production',
        stateRoot: path.join(nodeRoot, 'state'),
        directories: { 'telegram-bot-api-files': files },
      }),
    );
    const asked = await runProcess(
      [
        process.execPath,
        APPS_CLI,
        'deployment-directories',
        'shop',
        'primary',
        'production',
        '--capabilities',
        'telegram-bot-api-files',
        '--accounts',
        `${me.username}:${me.username}`,
        '--json',
      ],
      nodeRoot,
      { environmentWith: { DEVKIT_NODE_ROOT: nodeRoot } },
    );
    expect(asked.exitCode).toBe(0);
    expect(JSON.parse(asked.stdout)).toMatchObject({
      schema: 'deployment-directories-read/v1',
      directories: [{ target: files, uid: me.uid, mode: 0o700 }],
      accounts: [{ user: me.username, uid: me.uid }],
    });

    const refused = await runProcess(
      [
        process.execPath,
        APPS_CLI,
        'deployment-directories',
        'shop',
        'primary',
        'production',
        '--capabilities',
        'telegram-bot-api-files',
        '--json',
      ],
      nodeRoot,
      { environmentWith: { DEVKIT_NODE_ROOT: path.join(nodeRoot, 'elsewhere') } },
    );
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain(
      'node-directory-profile-unavailable',
    );
  }, 120_000);

  test('askDeploymentNode blames SSH transport on exit 255, preserves structured refusals, and suggests devkit update only on unknown remote commands', async () => {
    const dir = await tempRoot('devkit-node-ask-ssh-');
    const makeFakeSsh = async (name: string, script: string) => {
      const file = path.join(dir, name);
      await writeFileExactMode(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return file;
    };
    const ssh255 = await makeFakeSsh(
      'ssh-255',
      'echo "Permission denied (publickey)." >&2\nexit 255',
    );
    const sshRefusal = await makeFakeSsh(
      'ssh-refusal',
      'printf \'{"error":"node-profile-missing","details":{"message":"no profile"}}\\n\'\nexit 1',
    );
    const sshOldDevkit = await makeFakeSsh(
      'ssh-old',
      'echo "unknown command deployment-facts" >&2\nexit 2',
    );
    const ask = (ssh: string) =>
      askDeploymentNode({
        argv: ['apps', 'deployment-facts', 'app', 'primary', 'production', '--json'],
        node: { mode: 'ssh', sshHost: 'prod-node' },
        cwd: dir,
        ssh,
        schema: z.object({ ok: z.boolean() }),
        maxBytes: 64 * 1024,
      });

    let err255: unknown = null;
    try {
      await ask(ssh255);
    } catch (error) {
      err255 = error;
    }
    expect(err255).toBeInstanceOf(NodeUnanswered);
    expect(String(err255)).toContain('SSH failed before DevKit ran');
    expect(String(err255)).not.toContain('devkit update');

    let errRefusal: unknown = null;
    try {
      await ask(sshRefusal);
    } catch (error) {
      errRefusal = error;
    }
    expect(errRefusal).toBeInstanceOf(NodeUnanswered);
    expect(String(errRefusal)).toContain('no profile');
    expect(String(errRefusal)).not.toContain('devkit update');

    let errOld: unknown = null;
    try {
      await ask(sshOldDevkit);
    } catch (error) {
      errOld = error;
    }
    expect(errOld).toBeInstanceOf(NodeUnanswered);
    expect(String(errOld)).toContain('devkit update');
  });
});
