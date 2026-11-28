import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, mkdirExactMode, writeFileExactMode } from 'stitchdevkit';
import { deploymentReservationRecoveryReceiptFile } from '../src/deployment/reservation-recovery-receipt.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { recoverServingDeploymentReservations } from '../src/transports/deployment-reservation-recovery.ts';
import { portNativeFixture } from './port-native-fixture.ts';

test('serving transport reads the durable correction and rejects foreign receipts or a failed owner command', async () => {
  const f = await portNativeFixture();
  const nodeRoot = path.join(f.root, 'transport-node');
  const profile = hostAppsPlatformPaths({
    homeDirectory: f.root,
    targetRoot: nodeRoot,
  }).profileFile;
  await mkdirExactMode(path.dirname(profile), { recursive: true, mode: 0o750 });
  await writeFileExactMode(profile, await readFile(f.config.nodeProfileFile, 'utf8'), {
    mode: 0o600,
  });
  const ssh = path.join(f.root, 'ssh');
  const scp = path.join(f.root, 'scp');
  const faultFile = path.join(f.root, 'transport-fault');
  const savedReceipt = path.join(f.root, 'foreign-receipt.json');
  await writeFile(faultFile, 'none');
  await writeFileExactMode(
    ssh,
    `#!/usr/bin/env bun
const command=Bun.argv[3];if(!command)throw new Error('Missing SSH command');
const fault=await Bun.file(${JSON.stringify(faultFile)}).text();
if((fault==='foreign'&&command.includes('read-deployment-reservation-recovery'))||
   (fault==='foreign-identity'&&(command.includes('recover-deployment-reservations')||command.includes('read-deployment-reservation-recovery')))){
  console.log(await Bun.file(${JSON.stringify(savedReceipt)}).text());process.exit(0);
}
const child=Bun.spawn(['bash','-c',command],{env:{...Bun.env,DEVKIT_PORT_FIXTURE:${JSON.stringify(f.configFile)},DEVKIT_NODE_ROOT:${JSON.stringify(nodeRoot)},HOME:${JSON.stringify(f.root)}},stdout:'inherit',stderr:'inherit'});
const code=await child.exited;
process.exit(fault==='exit'&&command.includes('recover-deployment-reservations')?1:code);
`,
    { mode: 0o755 },
  );
  await writeFileExactMode(
    scp,
    `#!/usr/bin/env bash\nset -euo pipefail\nargs=("$@")\ndestination="\${args[-1]#*:}"\nunset 'args[-1]'\ncp "\${args[@]}" "$destination"\n`,
    { mode: 0o755 },
  );
  const recover = () =>
    recoverServingDeploymentReservations({
      config: {
        project: f.project,
        projectRoot: f.publisherRoot,
        runnerEntrypoint: path.join(import.meta.dir, 'fixtures/port-binding-cli.ts'),
        artifactRoot: path.join(f.root, 'artifact'),
      },
      request: f.request,
      executables: { ssh, scp },
    });
  const receipt = await recover();
  expect(receipt.changes.map((change) => change.to).sort()).toEqual([3065, 3066]);
  expect(
    JSON.parse(
      await readFile(
        deploymentReservationRecoveryReceiptFile(f.stateRoot, f.request.requestId),
        'utf8',
      ),
    ),
  ).toEqual(receipt);
  const { digest: _digest, ...body } = receipt;
  const foreign = {
    ...body,
    request: { ...body.request, requestId: crypto.randomUUID() },
  };
  await writeFile(
    savedReceipt,
    JSON.stringify({
      deploymentReservationRecovery: { ...foreign, digest: canonicalDigest(foreign) },
    }),
  );
  await writeFile(faultFile, 'foreign');
  await expect(recover()).rejects.toThrow('foreign evidence');
  const identityDrift = { ...body, identity: { ...body.identity, projectId: 'foreign' } };
  await writeFile(
    savedReceipt,
    JSON.stringify({
      deploymentReservationRecovery: {
        ...identityDrift,
        digest: canonicalDigest(identityDrift),
      },
    }),
  );
  await writeFile(faultFile, 'foreign-identity');
  await expect(recover()).rejects.toThrow('foreign evidence');
  await writeFile(faultFile, 'exit');
  await expect(recover()).rejects.toThrow('Deployment reservation recovery failed');
}, 120_000);
