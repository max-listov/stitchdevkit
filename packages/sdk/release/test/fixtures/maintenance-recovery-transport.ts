import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { resolveReleaseObservationIdentity } from '../../src/contract/observation.ts';
import type { ReleaseProject } from '../../src/contract/project.ts';
import { nodeHoldingDeployment } from './node-holding-deployment.ts';
import { openSshStandIn, STAND_IN_SCP } from './openssh-stand-in.ts';

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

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
  const configHome = path.join(input.root, 'config');
  await writeFileExactMode(
    ssh,
    openSshStandIn(`if [ "$#" -lt 2 ] || [ -z "$2" ]; then
  echo "SSH command missing" >&2
  exit 1
fi
command="$2"
fault="$(< ${shellQuote(faultFile)})"
if [ "$fault" = "stale" ] && [[ "$command" == *"/receipts/"* ]]; then
  # The node answers a receipt it holds, but an earlier one than the one asked for.
  single_quote="'"
  marker="'--evidence' '"
  evidence=""
  if [[ "$command" == *"$marker"* ]]; then
    rest="\${command#*"$marker"}"
    evidence="\${rest%%"$single_quote"*}"
  fi
  document="$(< ${shellQuote(savedReceipt)})"
  if [ -n "$evidence" ]; then
    printf '{"schema":"deployment-evidence-read/v1","identity":%s,"evidence":"%s","document":%s}\\n' ${shellQuote(JSON.stringify(identity))} "$evidence" "$document"
  else
    printf '{"schema":"deployment-evidence-read/v1","identity":%s,"document":%s}\\n' ${shellQuote(JSON.stringify(identity))} "$document"
  fi
  exit 0
fi
export PATH=${shellQuote(node.binRoot)}:"\${PATH:-}"
export DEVKIT_FIXTURE_CONFIG=${shellQuote(input.configFile)}
export HOME=${shellQuote(input.root)}
export XDG_CONFIG_HOME=${shellQuote(configHome)}
if [ "$fault" = "exit" ] && [[ "$command" == *"recover-database-maintenance"* ]]; then
  bash -c "$command" || true
  exit 1
fi
exec bash -c "$command"`),
    { mode: 0o755 },
  );
  await writeFileExactMode(scp, STAND_IN_SCP, { mode: 0o755 });
  return { ssh, scp, faultFile, savedReceipt };
}
