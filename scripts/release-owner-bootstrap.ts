import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  approvedNodeOwnerSource,
  type NodeOwnerSourceApproval,
} from '../packages/sdk/release/src/node/update/owner-source-identity.ts';
import {
  BoundedFileReadError,
  readBoundedRegularBytes,
  readBoundedRegularFile,
} from '../packages/sdk/src/bounded-file.ts';
import { fileChangedDuringRead } from '../packages/sdk/src/file-snapshot.ts';
import { assertPackedPackageContract } from '../packages/sdk/src/packed-package.ts';
import { shellQuote } from '../packages/sdk/src/shell-quote.ts';
import { replicaStagingCommand } from './release-replica-staging.ts';
import type { ReplicaCarrier } from './release-replicate.ts';

/** One owner-approved package covers source code, ordinary dependencies and native assets. */
export async function verifyOwnerSourceInstaller(input: {
  installer: string;
  approval: NodeOwnerSourceApproval;
  originRoot: string;
  trustKey: string;
}): Promise<void> {
  const installer = await readBoundedRegularBytes(input.installer, 268_435_456);
  if (
    createHash('sha256').update(installer).digest('hex') !==
    input.approval.installerSha256
  )
    throw new Error('owner-source-installer-digest-mismatch');
  await approvedNodeOwnerSource({
    originRoot: input.originRoot,
    publicKeyPem: await readBoundedRegularFile(input.trustKey, 16_384),
    approval: input.approval,
  });
  await assertPackedPackageContract({
    archivePath: input.installer,
    expectedName: 'stitchdevkit',
    expectedVersion: input.approval.version,
  });
}

/** The target checks its retained key and the independently expected archive before extraction. */
export function ownerSourceExecutionCommand(input: {
  scratch: string;
  approval: NodeOwnerSourceApproval;
  trustKey: string;
  sourceRoot: string;
  originRoot: string;
  skipUpdate?: boolean;
  targetRoot?: string;
}) {
  const archive = path.join(input.scratch, 'installer.tgz');
  const frozenArchive = path.join(input.scratch, 'approved.tgz');
  const approvalFile = path.join(input.scratch, 'approval.json');
  const approved = input.approval;
  const proof = `
import {createHash,createPublicKey} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
const BoundedFileReadError=${BoundedFileReadError.toString()};
const fileChangedDuringRead=${fileChangedDuringRead.toString()};
const read=${readBoundedRegularBytes.toString()};
const bytes=await read(${JSON.stringify(archive)},268435456);
if(createHash('sha256').update(bytes).digest('hex')!==${JSON.stringify(approved.installerSha256)})throw new Error('owner-source-installer-digest-mismatch');
const key=createPublicKey(await read(${JSON.stringify(input.trustKey)},16384));
if(createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex')!==${JSON.stringify(approved.keyId)})throw new Error('owner-source-trust-key-mismatch');
const frozen=await open(${JSON.stringify(frozenArchive)},constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY,0o400);try{await frozen.writeFile(bytes);await frozen.sync();}finally{await frozen.close();}
await Bun.write(${JSON.stringify(approvalFile)},${JSON.stringify(JSON.stringify(approved))});
`;
  /*
   * The package carries its own code and declares its ordinary dependencies; it does not vendor
   * them. It is installed the way a node's surface update installs it — `bun add` of the frozen
   * archive into a private root — so the entry runs with the exact dependency graph the package
   * pins, never with whatever the target has installed.
   */
  const packageRoot = path.join(input.scratch, 'package');
  const args = [
    'bun',
    '--no-install',
    path.join(
      packageRoot,
      'node_modules/stitchdevkit/release/src/node/update/owner-source-update-cli.js',
    ),
    '--approval',
    approvalFile,
    '--trust-key',
    input.trustKey,
    '--source-root',
    input.sourceRoot,
    '--origin-root',
    input.originRoot,
    ...(input.skipUpdate ? ['--no-update'] : []),
    ...(input.targetRoot ? ['--target-root', input.targetRoot] : []),
  ];
  return [
    'set -eu',
    `bun --no-install -e ${shellQuote(proof)}`,
    `mkdir ${shellQuote(packageRoot)}`,
    `printf '%s\\n' ${shellQuote(JSON.stringify({ name: 'stitchdevkit-owner-source', private: true }))} > ${shellQuote(path.join(packageRoot, 'package.json'))}`,
    `(cd ${shellQuote(packageRoot)} && BUN_INSTALL_CACHE_DIR=${shellQuote(path.join(input.scratch, 'cache'))} bun add ${shellQuote(frozenArchive)}) >&2`,
    args.map(shellQuote).join(' '),
  ].join('\n');
}

/** Authenticated owner transport; it cannot provision or replace the target-held public key. */
export async function carryOwnerSourceInstaller(input: {
  installer: string;
  approval: NodeOwnerSourceApproval;
  trustKey: string;
  sourceRoot: string;
  originRoot: string;
  stagingRoot: string;
  host?: string;
  skipUpdate?: boolean;
  carry: ReplicaCarrier;
  targetRoot?: string;
}): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const scratch = `${input.stagingRoot}.owner-${randomUUID()}`;
  const shell = (command: string) =>
    input.host ? ['ssh', input.host, command] : ['bash', '-c', command];
  const staging = {
    originRoot: input.originRoot,
    stagingRoot: scratch,
    trustKey: input.trustKey,
    retainedRoots: [input.sourceRoot],
  };
  const prepared = await input.carry(shell(replicaStagingCommand(staging, 'create')));
  if (!prepared.ok) return prepared;
  try {
    const copied = await input.carry([
      'rsync',
      '-a',
      input.installer,
      `${input.host ? `${input.host}:` : ''}${scratch}/installer.tgz`,
    ]);
    if (!copied.ok) return copied;
    return await input.carry(
      shell(
        ownerSourceExecutionCommand({
          scratch,
          approval: input.approval,
          trustKey: input.trustKey,
          sourceRoot: input.sourceRoot,
          originRoot: input.originRoot,
          skipUpdate: input.skipUpdate,
          ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
        }),
      ),
    );
  } finally {
    const removed = await input.carry(shell(replicaStagingCommand(staging, 'remove')));
    if (!removed.ok)
      console.error(`Owner installer scratch removal failed: ${removed.stderr}`);
  }
}
