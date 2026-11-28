import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';

/** Exercise the public SSH/SCP protocol against isolated native fixture state. */
export async function maintenanceRecoveryTransport(input: {
  root: string;
  configFile: string;
}) {
  const ssh = path.join(input.root, 'ssh');
  const scp = path.join(input.root, 'scp');
  const faultFile = path.join(input.root, 'transport-fault');
  const savedReceipt = path.join(input.root, 'saved-receipt.json');
  await writeFile(faultFile, 'none');
  await writeFileExactMode(
    ssh,
    `#!/usr/bin/env bun
const command = Bun.argv[3];
if (!command) throw new Error('SSH command missing');
const fault = await Bun.file(${JSON.stringify(faultFile)}).text();
if (fault === 'stale' && command.includes('/receipts/')) {
  console.log(await Bun.file(${JSON.stringify(savedReceipt)}).text());
  process.exit(0);
}
const child = Bun.spawn(['bash', '-c', command], {
  env: { ...Bun.env,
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
  await writeFileExactMode(
    scp,
    `#!/usr/bin/env bash\nset -euo pipefail\nargs=("$@")\ndestination="\${args[-1]#*:}"\nunset 'args[-1]'\ncp "\${args[@]}" "$destination"\n`,
    { mode: 0o755 },
  );
  return { ssh, scp, faultFile, savedReceipt };
}
