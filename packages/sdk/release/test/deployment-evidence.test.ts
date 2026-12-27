import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { fileSha256 } from '../../src/file-sha256.ts';
import { launcherEvidenceRoot } from '../src/artifact/launcher-evidence.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import {
  deploymentEvidenceFile,
  readDeploymentEvidence,
} from '../src/deployment/deployment-evidence.ts';
import { readDeploymentLauncher } from '../src/deployment/deployment-launcher-read.ts';
import { askNodeDeploymentEvidence } from '../src/transports/node-ask.ts';
import { nodeHoldingDeployment } from './fixtures/node-holding-deployment.ts';
import { openSshStandIn } from './fixtures/openssh-stand-in.ts';

const temp = temporaryRoots();
const IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'evidence',
  deploymentId: 'primary',
  environment: 'production',
};

/*
 * What the release machine may ask a node about a deployment is evidence named by its place in the
 * deployment's layout, never a file of the node: `apps deployment-evidence` resolves the root
 * itself and answers only JSON under `state/` or a release's own `.release.json`.
 */
describe('a deployment answers its evidence, and only its evidence', () => {
  test('a path outside the layout is refused by name before anything is read', () => {
    for (const asked of [
      '/etc/shadow',
      '../other/state/x.json',
      'state/../../etc/x.json',
      'state/./x.json',
      '.env',
      'state/runtime/receipt.txt',
      'releases/abc/.release.json',
      'current/package.json',
    ])
      expect(() => deploymentEvidenceFile('/srv/d', asked)).toThrow(
        'deployment-evidence-outside-layout',
      );
    expect(deploymentEvidenceFile('/srv/d', 'state/runtime/receipts/a.json')).toBe(
      '/srv/d/state/runtime/receipts/a.json',
    );
    expect(
      deploymentEvidenceFile('/srv/d', `releases/${'a'.repeat(40)}/.release.json`),
    ).toBe(`/srv/d/releases/${'a'.repeat(40)}/.release.json`);
  });

  test('the reader answers the document, and refuses a missing or non-JSON one by name', async () => {
    const root = await temp('deployment-evidence-');
    await mkdir(path.join(root, 'state/runtime'), { recursive: true });
    await writeFile(path.join(root, 'state/runtime/ok.json'), '{"status":"verified"}\n');
    await writeFile(path.join(root, 'state/runtime/torn.json'), '{"status":');
    expect(await readDeploymentEvidence(root, 'state/runtime/ok.json')).toEqual({
      status: 'verified',
    });
    await expect(readDeploymentEvidence(root, 'state/runtime/gone.json')).rejects.toThrow(
      'deployment-evidence-unreadable: state/runtime/gone.json of this deployment cannot be read',
    );
    await expect(readDeploymentEvidence(root, 'state/runtime/torn.json')).rejects.toThrow(
      'deployment-evidence-unreadable: state/runtime/torn.json of this deployment is not JSON',
    );
  });

  test('a node command refuses a malformed question by the field it names, and answers a well-formed one', async () => {
    const root = await temp('deployment-node-question-');
    const node = await nodeHoldingDeployment({
      root,
      identity: IDENTITY,
      runtimeRoot: path.join(root, 'deployment'),
    });
    const apps = (...args: string[]) =>
      runProcess(
        [
          path.join(node.binRoot, 'apps'),
          ...args.slice(0, 1),
          IDENTITY.projectId,
          IDENTITY.deploymentId,
          IDENTITY.environment,
          ...args.slice(1),
          '--json',
        ],
        root,
        { timeoutMs: 60_000 },
      );
    const sha = 'a'.repeat(40);
    const malformed = await apps(
      'deployment-launcher',
      '--invocationId',
      'inv-1',
      '--sha',
      sha,
    );
    expect(malformed.exitCode).toBe(1);
    /* A refusal is written to stderr, the answer to stdout. */
    expect(malformed.stderr).toContain('invocationId: Invalid UUID');
    expect(malformed.stderr).not.toContain('INTERNAL_SERVER_ERROR');
    const badSha = await apps(
      'deployment-superseded',
      '--unitId',
      'u',
      '--version',
      '1',
      '--sha',
      'zz',
    );
    expect(badSha.exitCode).toBe(1);
    expect(badSha.stderr).toContain('sha: Invalid string');
    const answered = await apps(
      'deployment-launcher',
      '--invocationId',
      '11111111-1111-4111-8111-111111111111',
      '--sha',
      sha,
      '--timeoutMs',
      '5000',
    );
    expect(answered.exitCode).toBe(0);
    expect(JSON.parse(answered.stdout)).toMatchObject({
      schema: 'deployment-launcher-read/v1',
      outcome: 'unavailable',
    });
  });

  test('the launcher question runs the observer the release staged, never one whose bytes changed', async () => {
    const deploymentRoot = await temp('deployment-launcher-');
    const invocationId = '11111111-1111-4111-8111-111111111111';
    const sha = 'b'.repeat(40);
    const root = launcherEvidenceRoot(deploymentRoot, invocationId);
    await mkdir(root, { recursive: true });
    const ran = path.join(deploymentRoot, 'observer-ran');
    const observer = `await Bun.write(${JSON.stringify(ran)}, process.argv.slice(2).join(' '));\nconsole.log(JSON.stringify({ state: 'running' }));\n`;
    await writeFile(path.join(root, 'observer.js'), observer);
    await writeFile(
      path.join(root, 'checksums.sha256'),
      `${await fileSha256(path.join(root, 'observer.js'))}  observer.js\n`,
    );
    const ask = () =>
      readDeploymentLauncher({
        deploymentRoot,
        invocationId,
        sha,
        progressFrom: 42,
        timeoutMs: 60_000,
      });
    expect(await ask()).toEqual({
      outcome: 'observed',
      observation: { state: 'running' },
    });
    expect(await readFile(ran, 'utf8')).toBe(`observe ${invocationId} ${sha} 42`);
    await rm(ran);
    const unavailable: Awaited<ReturnType<typeof readDeploymentLauncher>> = {
      outcome: 'unavailable',
      observation: null,
    };
    await writeFile(path.join(root, 'observer.js'), `${observer}// changed\n`);
    expect(await ask()).toEqual(unavailable);
    /* A list naming a file outside the root vouches for nothing either. */
    await writeFile(
      path.join(root, 'checksums.sha256'),
      `${'0'.repeat(64)}  ../outside\n`,
    );
    expect(await ask()).toEqual(unavailable);
    expect(await Bun.file(ran).exists()).toBe(false);
  });

  test('an answer about other evidence than was asked is refused, not believed', async () => {
    const root = await temp('deployment-evidence-ask-');
    const ssh = path.join(root, 'ssh');
    const answer = (evidence: string) =>
      JSON.stringify({
        schema: 'deployment-evidence-read/v1',
        identity: IDENTITY,
        evidence,
        document: { status: 'verified' },
      });
    const ask = async (answered: string) => {
      await writeFileExactMode(
        ssh,
        openSshStandIn(`printf '%s\\n' ${JSON.stringify(answer(answered))}`),
        { mode: 0o755 },
      );
      return askNodeDeploymentEvidence({
        identity: IDENTITY,
        evidence: 'state/runtime/attempt.json',
        node: { mode: 'ssh', sshHost: 'node.invalid' },
        cwd: root,
        ssh,
      });
    };
    expect(await ask('state/runtime/attempt.json')).toEqual({ status: 'verified' });
    await expect(ask('state/runtime/other.json')).rejects.toThrow(
      'node-answer-mismatch: asked for state/runtime/attempt.json of evidence/primary/production, answered state/runtime/other.json',
    );
  });
});
