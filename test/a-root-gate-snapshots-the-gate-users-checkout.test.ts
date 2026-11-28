import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { orNullWhenAbsent } from 'stitchdevkit';
import { ensureCandidateWorktree } from '../scripts/release-transaction/candidate-workspace.ts';
import { createTransactionContext } from '../scripts/release-transaction/context.ts';
import { runHostCommand } from '../scripts/release-transaction/host-command.ts';
import { missingFrom, needs, testRequiring } from './fixtures/native-required.ts';
import { transactionFixture } from './fixtures/release-transaction-host.ts';
import { requireProcess } from './fixtures/run-process.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.command('runuser')),
);

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const configBytes = (file: string) => orNullWhenAbsent(() => readFile(file));

nativeTest(
  'the root controller snapshots a real gate-user checkout without trusting its neighbour',
  async () => {
    // The fixture selects an ordinary Linux account, independently of the node's gateUser.
    const gateUser = 'daemon';
    const uid = Number(await requireProcess(['id', '-u', gateUser], '/'));
    expect(uid).toBeGreaterThan(0);
    const callerConfig = path.join(homedir(), '.gitconfig');
    const originalConfig = await configBytes(callerConfig);
    // The native lane's own scratch is private to root; both users must traverse this parent.
    const fixture = await transactionFixture({ temporaryBase: '/tmp' });
    await chmod(path.dirname(fixture.repository), 0o755);
    await writeFile(path.join(fixture.repository, 'tool.sh'), '#!/bin/sh\nexit 0\n');
    await chmod(path.join(fixture.repository, 'tool.sh'), 0o755);
    await symlink('packages/a/a.ts', path.join(fixture.repository, 'link'));
    await requireProcess(['git', 'add', '--', 'tool.sh', 'link'], fixture.repository);
    await requireProcess(
      ['git', 'commit', '-m', 'test(gate): declare executable and symlink'],
      fixture.repository,
    );
    const candidateSha = await requireProcess(
      ['git', 'rev-parse', 'HEAD'],
      fixture.repository,
    );
    const sourceIndex = await readFile(path.join(fixture.repository, '.git/index'));
    const sourceConfig = await readFile(path.join(fixture.repository, '.git/config'));
    const tx = createTransactionContext(
      { ...fixture.profile, candidateSha, gateUser },
      { ...fixture.environment, host: runHostCommand, ownerUid: 0 },
    );
    await mkdir(tx.root, { recursive: true });
    const workspace = await ensureCandidateWorktree(tx);
    expect((await stat(workspace)).uid).toBe(uid);
    expect((await stat(path.join(workspace, '.git'))).uid).toBe(uid);
    const workspaceIndex = await readFile(path.join(workspace, '.git/index'));
    const workspaceEntries = await tx.shell.gateUser(
      ['git', 'ls-files', '--stage', '-z'],
      workspace,
    );
    const gateHome = path.join(tx.root, 'gate-home');
    const snapshot = path.join(tx.root, 'snapshot-run', 'tree');
    const module = (file: string) =>
      JSON.stringify(path.resolve(import.meta.dir, '../scripts', file));
    const proof = await runHostCommand({
      user: 'root',
      cwd: workspace,
      timeoutMs: 30_000,
      argv: [
        'bun',
        '-e',
        `import {mkdir,readFile,readlink,stat} from 'node:fs/promises';
         import {createHash} from 'node:crypto';
         import {runFiniteCommand,requireExitZero,commandText} from ${module('../packages/sdk/src/index.ts')};
         import {takeGateSnapshot,describeSnapshotAgreement} from ${module('gate-snapshot.ts')};
         import {copyLooseObjects,handToGateAccount,asGateAccount} from ${module('gate-account.ts')};
         const checkout=${JSON.stringify(workspace)},target=${JSON.stringify(snapshot)};
         const scratch=${JSON.stringify(path.dirname(snapshot))};
         await mkdir(scratch,{recursive:true});
         const snapshot=await takeGateSnapshot({checkout,target});
         await copyLooseObjects({checkout,snapshot:target});
         const runAs={account:${JSON.stringify(gateUser)},...await handToGateAccount({scratch,account:${JSON.stringify(gateUser)}})};
         const git=async(args)=>{const observed=await runFiniteCommand({argv:asGateAccount(['git',...args],runAs),cwd:target,environment:'ambient',descendants:'terminate-after-leader',output:{capture:{maxBytes:4096}},timeoutMs:10000});requireExitZero(observed,'gate user reads the snapshot');return commandText(observed,'stdout',{trim:false});};
         console.log(JSON.stringify({uid:process.getuid(),snapshotUid:(await stat(target)).uid,sha:(await git(['rev-parse','HEAD'])).trim(),index:createHash('sha256').update(await git(['ls-files','--stage','-z'])).digest('hex'),mode:(await stat(target+'/tool.sh')).mode&511,link:await readlink(target+'/link'),bytes:await readFile(target+'/packages/a/a.ts','utf8'),agreement:await describeSnapshotAgreement(checkout,snapshot)}));`,
      ],
    });
    expect(JSON.parse(proof)).toMatchObject({
      uid: 0,
      snapshotUid: uid,
      sha: candidateSha,
      index: digest(Buffer.from(workspaceEntries)),
      mode: 0o755,
      link: 'packages/a/a.ts',
      bytes: '1\n',
    });
    expect(JSON.parse(proof).agreement).toContain('the working tree is the snapshot');
    // A resume repeats preparation; only these two exact entries belong to its private HOME.
    await ensureCandidateWorktree(tx);
    expect(
      await tx.shell.gateUser(
        ['git', 'config', '--global', '--get-all', 'safe.directory'],
        gateHome,
      ),
    ).toBe(`${workspace}\n${workspace}/.git`);
    const neighbour = path.join(tx.root, 'neighbour');
    await tx.shell.root(
      ['git', 'clone', '--quiet', fixture.repository, neighbour],
      tx.root,
    );
    await tx.shell.handToGateUser(neighbour);
    /*
     * Asked through a command that reads the neighbour's own configuration. `git ls-remote <path>`
     * used to be refused the same way and is not since Git 2.45.1, which lets a read-only fetch from
     * another user's repository through without the ownership check: that answer says nothing about
     * whether the controller trusts the neighbour's config, which is what this proves.
     */
    await expect(
      runHostCommand({
        user: 'root',
        cwd: workspace,
        timeoutMs: 10000,
        argv: ['git', '-C', neighbour, 'rev-parse', 'HEAD'],
      }),
    ).rejects.toThrow('dubious ownership');
    expect(await readFile(path.join(workspace, '.git/index'))).toEqual(workspaceIndex);
    expect(await readFile(path.join(fixture.repository, '.git/index'))).toEqual(
      sourceIndex,
    );
    expect(await readFile(path.join(fixture.repository, '.git/config'))).toEqual(
      sourceConfig,
    );
    expect(await configBytes(callerConfig)).toEqual(originalConfig);
  },
  60_000,
);
