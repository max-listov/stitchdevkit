import {
  stampManagedLaunchdPlist,
  unstampManagedLaunchdPlist,
} from '../../src/supervisor/launchd-managed-plist.ts';

/** The signed StitchDevKit launcher of a fixture home, as a test driver hands it out. */
export function fixtureLaunchdLauncher(homeDir: string) {
  return {
    executable: `${homeDir}/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher`,
    bundleIdentifier: 'com.stitchdevkit.agent',
  };
}

/**
 * The plist an earlier release wrote for the same owned job: its command started directly, with
 * no launcher before it and no `AssociatedBundleIdentifiers`, stamped for the same owner.
 */
export function directLaunchdPlist(
  signed: string,
  kind: 'quick-run' | 'dev-stand',
  launcher: { executable: string; bundleIdentifier: string },
  keepAssociation = false,
): string {
  const owned = unstampManagedLaunchdPlist(signed, kind);
  if (owned === null) throw new Error('the plist is not owned');
  const association = `    <key>AssociatedBundleIdentifiers</key>\n    <array>\n      <string>${launcher.bundleIdentifier}</string>\n    </array>\n`;
  const program = `      <string>${launcher.executable}</string>\n`;
  if (!owned.body.includes(association) || !owned.body.includes(program))
    throw new Error('the plist is not started through the launcher');
  const command = owned.body.replace(program, '');
  const body = keepAssociation ? command : command.replace(association, '');
  return stampManagedLaunchdPlist(body, kind, owned.metadata).contents;
}
