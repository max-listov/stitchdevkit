import { describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { DEFAULT_SYSTEMD_START_LIMIT } from '../src/contract/systemd-policy.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import { readReleaseEvidenceFile } from '../src/transports/outcome-read.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';

const temp = temporaryRoots();

/*
 * `sshAgent: 'none'` is a word in a release declaration, and it protects nothing until it is an
 * option of the ssh a release starts. This follows it the whole way: the declaration is parsed as
 * a project's is (`defineManagedApplicationRelease`), made the deploy configuration, and handed to
 * a real transport (`readReleaseEvidenceFile`, the read of a release's evidence on its target)
 * whose ssh is a stand-in. The stand-in for a keys-only target refuses, exit 97, a call that does
 * not refuse the agent (`IdentityAgent=none`) or that would share a master opened with one, so a
 * policy lost anywhere between the declaration and the argv — a project rebuilt as
 * `{ sshHost }`, a transport that takes the host alone — fails here, naming the arguments.
 */

const application: DefineManagedApplicationReleaseInput['application'] = {
  id: 'policy-worker',
  entrypoint: 'dist/index.js',
  inputs: ['src/**', 'package.json', 'bun.lock'],
  outputs: ['dist'],
  scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
  resourceLimits: { gates: { memoryMb: 512 }, builds: { memoryMb: 512 } },
  runtime: {
    mode: 'systemd',
    runtimeRoot: '/srv/policy-worker',
    environmentFile: '/etc/policy-worker/env',
    unit: 'policy-worker.service',
    launcher: '/usr/local/bin/bun',
    user: 'worker',
    group: 'worker',
    policy: {
      memoryHigh: 'memory-max',
      memorySwap: 'disabled',
      tasksMax: 64,
      oomPolicy: 'stop',
      killMode: 'mixed',
      restart: { condition: 'on-failure', delayMs: 5_000 },
      startLimit: DEFAULT_SYSTEMD_START_LIMIT,
    },
    probe: { kind: 'application-state', timeoutMs: 30_000 },
  },
  resourceBudget: { memoryMb: 128, cpuPercent: 50 },
};

function declaration(
  sshAgent: DefineManagedApplicationReleaseInput['project']['sshAgent'],
): DefineManagedApplicationReleaseInput {
  return {
    application,
    project: {
      branch: 'main',
      sshHost: 'release-target.invalid',
      ...(sshAgent === undefined ? {} : { sshAgent }),
      stateDirectories: ['data', 'logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
    },
  };
}

/**
 * The target's ssh: records the options it was given, judges them as `refuses` says, then runs the
 * remote command here, where the evidence file is.
 */
const standIn = (record: string, refuses: 'agent' | 'nothing') =>
  openSshStandIn(
    [
      `printf '%s\\n' "$devkit_given" >> ${JSON.stringify(record)}`,
      ...(refuses === 'agent'
        ? [
            'if [ "$devkit_agent" != none ]; then',
            '  echo "stand-in ssh: the agent is not refused: $devkit_given" >&2; exit 97',
            'fi',
            'case "$devkit_given" in *"/ssh/keys-%C"*) ;; *)',
            '  echo "stand-in ssh: a master that may hold an agent: $devkit_given" >&2; exit 97 ;; esac',
          ]
        : []),
      'exec bash -c "$2"',
    ].join('\n'),
  );

async function readThroughTheTarget(
  sshAgent: DefineManagedApplicationReleaseInput['project']['sshAgent'],
  refuses: 'agent' | 'nothing',
) {
  const root = await temp('declared-agent-policy-');
  const record = path.join(root, 'ssh-options');
  const ssh = path.join(root, 'ssh');
  await writeFile(ssh, standIn(record, refuses));
  await chmod(ssh, 0o755);
  const evidence = path.join(root, 'attempt.json');
  await writeFile(evidence, '{"status":"verified"}\n');
  const config = defineReleaseDeployConfig({
    project: defineManagedApplicationRelease(declaration(sshAgent)).project,
    projectRoot: root,
    artifactRoot: path.join(root, '.release-artifacts'),
    runnerEntrypoint: path.join(root, 'scripts/release/runner.ts'),
  });
  const read = readReleaseEvidenceFile({ config, ssh, mode: 'direct', file: evidence });
  return { read, options: async () => Bun.file(record).text() };
}

describe('a declared agent policy reaches the ssh a release starts', () => {
  test('sshAgent none in the declaration is IdentityAgent=none and the keys-only master on the target', async () => {
    const target = await readThroughTheTarget('none', 'agent');
    expect((await target.read).trim()).toBe('{"status":"verified"}');
    const options = await target.options();
    expect(options).toContain('-o IdentityAgent=none');
    expect(options).toMatch(/-o ControlPath=\S+\/ssh\/keys-%C /);
    expect(options).toContain('-o ForwardAgent=no');
  });

  test('negative control: a declaration without the field is refused by the keys-only target', async () => {
    const target = await readThroughTheTarget(undefined, 'agent');
    await expect(target.read).rejects.toThrow('stand-in ssh: the agent is not refused:');
  });

  test('without the field an agent may authenticate, on a master of its own', async () => {
    const target = await readThroughTheTarget(undefined, 'nothing');
    expect((await target.read).trim()).toBe('{"status":"verified"}');
    const options = await target.options();
    expect(options).not.toContain('IdentityAgent');
    expect(options).toMatch(/-o ControlPath=\S+\/ssh\/agent-%C /);
  });

  test('a policy the schema does not know is refused when the declaration is read', () => {
    /* A declaration read from a file the schema has not judged yet: its fields are any value. */
    const read = JSON.parse(JSON.stringify(declaration('none')));
    read.project.sshAgent = 'forward';
    read.application = application;
    expect(() => defineManagedApplicationRelease(read)).toThrow(/sshAgent/);
  });
});
