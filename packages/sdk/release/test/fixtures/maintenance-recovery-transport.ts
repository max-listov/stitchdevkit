import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { resolveReleaseObservationIdentity } from '../../src/contract/observation.ts';
import type { ReleaseProject } from '../../src/contract/project.ts';
import { nodeHoldingDeployment } from './node-holding-deployment.ts';
import { OPENSSH_ARGV_IN_BUN, STAND_IN_SCP } from './openssh-stand-in.ts';

/** Exercise the public SSH/SCP protocol against isolated native fixture state. */
export async function maintenanceRecoveryTransport(input: {
  root: string;
  configFile: string;
  runtimeRoot: string;
  project: ReleaseProject;
}) {
  /* The node answers its evidence (`apps deployment-evidence`) from the root it holds. */
  const identity = resolveReleaseObservationIdentity(input.project);
  if (!identity)
    throw new Error('the maintenance fixture project declares no deployment');
  const node = await nodeHoldingDeployment({
    root: input.root,
    identity,
    runtimeRoot: input.runtimeRoot,
  });
  const ssh = path.join(input.root, 'ssh');
  const scp = path.join(input.root, 'scp');
  const faultFile = path.join(input.root, 'transport-fault');
  const savedReceipt = path.join(input.root, 'saved-receipt.json');
  await writeFile(faultFile, 'none');
  await writeFileExactMode(
    ssh,
    `#!/usr/bin/env bun
${OPENSSH_ARGV_IN_BUN}
const command = openSshArgv[1];
if (!command) throw new Error('SSH command missing');
const fault = await Bun.file(${JSON.stringify(faultFile)}).text();
if (fault === 'stale' && command.includes('/receipts/')) {
  /* The node answers a receipt it holds, but an earlier one than the one asked for. */
  const evidence = command.match(/'--evidence' '([^']+)'/)?.[1];
  console.log(JSON.stringify({
    schema: 'deployment-evidence-read/v1',
    identity: ${JSON.stringify(identity)},
    evidence,
    document: JSON.parse(await Bun.file(${JSON.stringify(savedReceipt)}).text()),
  }));
  process.exit(0);
}
const child = Bun.spawn(['bash', '-c', command], {
  env: { ...Bun.env,
    PATH: ${JSON.stringify(node.binRoot)} + ':' + (Bun.env.PATH ?? ''),
    DEVKIT_FIXTURE_CONFIG: ${JSON.stringify(input.configFile)},
    HOME: ${JSON.stringify(input.root)},
    XDG_CONFIG_HOME: ${JSON.stringify(path.join(input.root, 'config'))}
  }, stdout: 'inherit', stderr: 'inherit'
});
const code = await child.exited;
process.exit(fault === 'exit' && command.includes('recover-database-maintenance') ? 1 : code);
`,
    { mode: 0o755 },
  );
  await writeFileExactMode(scp, STAND_IN_SCP, { mode: 0o755 });
  return { ssh, scp, faultFile, savedReceipt };
}
