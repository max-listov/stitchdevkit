import path from 'node:path';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { trafficSwitchClient } from '../../traffic-switch/client.ts';
import {
  applyTrafficSwitchNode,
  formatTrafficSwitchOutcome,
  type TrafficSwitchAsset,
} from '../../traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../../traffic-switch/node-layout.ts';
import { TrafficSwitchInstallRefusal } from '../../traffic-switch/node-systemctl.ts';
import { migrateNodeLegacySwitchServices } from '../../traffic-switch/service-migration.ts';
import { hostAppsPlatformPaths } from '../paths.ts';

/** The asset name the release gives the switch, which carries the version it was built as. */
const ASSET_NAME = /^devkit-switch-(.+)-linux-(?:amd64|arm64)$/;

/**
 * The switch asset the updater handed the installer, both flags or neither, refused before the
 * install writes anything.
 */
export function trafficSwitchAssetOf(input: {
  asset: string | undefined;
  sha256: string | undefined;
}): TrafficSwitchAsset | null {
  if (input.asset === undefined && input.sha256 === undefined) return null;
  if (input.asset === undefined || input.sha256 === undefined)
    throw new Error(
      'devkit apps-install: --traffic-switch-asset and --traffic-switch-sha256 are given together',
    );
  const version = ASSET_NAME.exec(path.basename(input.asset))?.[1];
  if (version === undefined)
    throw new Error(
      `devkit apps-install: ${path.basename(input.asset)} is not named devkit-switch-<version>-linux-<arch>`,
    );
  return { path: input.asset, sha256: input.sha256, version };
}

/**
 * After the node's own install: bring the traffic switch to the node's declaration. It runs only
 * against the running system on Linux, and its outcome is a line on stderr; a refusal is said
 * there and leaves the install standing, since the DevKit generation it follows is already proved
 * and `apps doctor` names a switch that is not what the node declares.
 */
export async function applyNodeTrafficSwitch(input: {
  platform: NodeJS.Platform;
  targetRoot: string | undefined;
  asset: TrafficSwitchAsset | null;
  apply?: typeof applyTrafficSwitchNode;
  migrate?: (layout: TrafficSwitchNodeLayout) => Promise<{
    readonly migrated: readonly { readonly from: string; readonly to: string }[];
  }>;
  say?: (line: string) => void;
}): Promise<void> {
  const say = input.say ?? ((line: string) => console.error(line));
  if (input.platform !== 'linux') return;
  const targetRoot = nodeTargetRoot({ targetRoot: input.targetRoot });
  if (targetRoot !== '/') return;
  try {
    const layout = trafficSwitchNodeLayout({ targetRoot });
    const outcome = await (input.apply ?? applyTrafficSwitchNode)({
      layout,
      asset: input.asset,
    });
    say(formatTrafficSwitchOutcome(outcome));
    const runMigration =
      input.migrate ??
      (input.apply === undefined
        ? (nodeLayout: TrafficSwitchNodeLayout) =>
            migrateNodeLegacySwitchServices({
              client: trafficSwitchClient({ socketPath: nodeLayout.controlSocket }),
              stateRoot: hostAppsPlatformPaths({}).stateRoot,
            })
        : undefined);
    if (
      runMigration !== undefined &&
      (outcome.action === 'installed' ||
        outcome.action === 'updated' ||
        outcome.action === 'unchanged' ||
        outcome.action === 'kept-without-asset')
    ) {
      try {
        const migrated = await runMigration(layout);
        if (migrated.migrated.length > 0) {
          say(
            `traffic-switch: migrated ${migrated.migrated.length} legacy service(s): ${migrated.migrated.map((entry) => `${entry.from} -> ${entry.to}`).join(', ')}`,
          );
        }
      } catch (migrationError) {
        // tolerates: absent catalog or unreachable switch after install; apps reconcile and doctor report any leftover drift.
        say(
          `traffic-switch: legacy migration skipped (${migrationError instanceof Error ? migrationError.message : String(migrationError)})`,
        );
      }
    }
  } catch (error) {
    if (!(error instanceof TrafficSwitchInstallRefusal)) throw error;
    say(`traffic-switch: refused ${error.message}`);
  }
}
