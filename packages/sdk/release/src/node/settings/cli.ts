import { existsSync } from 'node:fs';
import path from 'node:path';
import { defineSettingsCommand } from 'stitchkit/cli';
import { type AnyProgramSettings, SettingsError } from 'stitchkit/program';
import packageMetadata from '../../../../package.json' with { type: 'json' };
import { runTerminalCli } from '../../terminal/terminal-cli.ts';
import {
  readSystemdSliceServices,
  readSystemdUnitStates,
} from '../memory/systemd-stand-control.ts';
import { hostLayoutReceiptPath } from '../policy/layout.ts';
import type { ReleaseMemorySystemdProbe } from '../policy/release-memory-contract.ts';
import { mayWriteSettings } from './before-run.ts';
import { changeableNodeSettings, takeOlderSettings } from './change.ts';
import { machineChecks } from './checks.ts';
import { nodeFolders } from './folders.ts';
import { olderSettingsFiles } from './node-settings.ts';
import { NODE_SETTINGS_FILE } from './places.ts';

/**
 * `devkit settings`: every setting of this node, one of them, or a new value with its reason.
 *
 * It first takes what older versions of DevKit hold in files of their own. An account that may not
 * write the settings of a machine still reads them.
 */
export async function runNodeSettingsCli(input: {
  args: readonly string[];
  targetRoot?: string;
  platform?: NodeJS.Platform;
  homeDirectory?: string;
  systemd?: ReleaseMemorySystemdProbe;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}): Promise<number> {
  const stdout = input.stdout ?? ((text: string) => void process.stdout.write(text));
  const stderr = input.stderr ?? ((text: string) => void process.stderr.write(text));
  const folders = nodeFolders(input);
  const settings: AnyProgramSettings = changeableNodeSettings({
    folders,
    checks: machineChecks({
      layoutFile: hostLayoutReceiptPath(input.targetRoot),
      platform: input.platform ?? process.platform,
      systemd: input.systemd ?? {
        inspectUnits: readSystemdUnitStates,
        sliceServices: readSystemdSliceServices,
      },
      listed: () => {
        const now = settings
          .list()
          .filter(({ name }) => name === 'pause-stands' || name === 'keep-stands');
        return new Set(now.flatMap(({ value }) => Object.keys(value ?? {})));
      },
    }),
  });
  if (mayWriteSettings(folders.config))
    for (const line of await takeOlderSettings(folders)) stderr(`→ settings: ${line}\n`);
  else if (!existsSync(path.join(folders.config, NODE_SETTINGS_FILE))) {
    const [older] = olderSettingsFiles(folders.config);
    if (older !== undefined)
      throw new SettingsError(
        'REFUSED',
        `the settings of this machine are still in ${path.dirname(older)}; run \`sudo devkit settings\` once to move them`,
      );
  }
  let exitCode = 0;
  await runTerminalCli({
    name: 'devkit',
    title: 'DevKit',
    version: packageMetadata.version,
    argv: ['settings', ...input.args],
    stdout,
    stderr,
    exit: (code) => {
      exitCode = code;
    },
    commands: [defineSettingsCommand(settings)],
    commandSettings: { settings: { positionals: ['name', 'key', 'value'] } },
  });
  return exitCode;
}
