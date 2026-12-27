import path from 'node:path';
import {
  diffQualityPluginSnapshot,
  snapshotQualityPluginDirectory,
} from './consumer-update/mechanical-plugins-migration.ts';
import { lstatOrNull, statOrNull } from './fs-presence.ts';
import { DEVKIT_PACKAGE_NAME } from './package-identity.ts';
import { declarationsOf, runPreviewCommand } from './package-preview.ts';

/** What became of the linter rules a project keeps, after its DevKit was replaced. */
export type PreviewedRules =
  | {
      readonly status: 'rebuilt';
      readonly directory: string;
      readonly files: readonly string[];
    }
  | { readonly status: 'failed'; readonly directory: string; readonly reason: string };

/**
 * Write the linter rules of a project again with the DevKit that was just installed in it.
 *
 * The rules that depend on the boundaries of a project are files of the project, so another DevKit
 * leaves those of the one before, and the linter goes on with them while the policy is no longer
 * active. The installed command writes them, not the running one: they belong to its version.
 *
 * The package is in place by then, so a refusal is told and not thrown. Null for another package and
 * for a project that keeps no rules.
 */
export async function rebuildPreviewedRules(
  root: string,
  name: string,
): Promise<PreviewedRules | null> {
  if (name !== DEVKIT_PACKAGE_NAME) return null;
  const before = await snapshotQualityPluginDirectory(root);
  if ((await statOrNull(before.dir))?.isDirectory() !== true) return null;
  const directory = before.relativeDir;
  try {
    await runPreviewCommand(
      [
        'bun',
        '--no-install',
        await installedDevkit(root),
        'quality',
        'plugins',
        directory,
      ],
      root,
      'devkit quality plugins',
    );
    const changed = await diffQualityPluginSnapshot(root, before);
    return { status: 'rebuilt', directory, files: changed?.files ?? [] };
  } catch (error) {
    return {
      status: 'failed',
      directory,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The `devkit` of the project: at its root, or beside the manifest that declares it. */
async function installedDevkit(root: string): Promise<string> {
  const declaring = (await declarationsOf(root, DEVKIT_PACKAGE_NAME)).map((one) =>
    path.dirname(one.file),
  );
  for (const directory of [root, ...declaring]) {
    const command = path.join(directory, 'node_modules', '.bin', 'devkit');
    if ((await lstatOrNull(command)) !== null) return command;
  }
  throw new Error(`no devkit command is installed in ${root}`);
}
