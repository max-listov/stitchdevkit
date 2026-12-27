import { unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import { underNodeRoot } from '../../../../src/node-target-root.ts';

/** The line every version of the earlier `install.sh` wrote into the command it made. */
const EARLIER_INSTALLER_MARK = '# stitchdevkit-install-shim';
/** How that command starts the package: with `bun` of 0.332.0 and earlier, with `"$bun"` after it. */
const STARTS_EARLIER_PACKAGE = /^exec (?:bun|"\$bun") '([^']+)\/package\/[^']+' "\$@"$/m;
const COMMAND_BYTES = 16 * 1024;

/**
 * Remove the `devkit` that the earlier `install.sh` put into `~/.local/bin` of the account.
 *
 * A login shell looks there before `/usr/local/bin`, so on a node it goes on answering with the
 * version it was installed with, whatever the node was updated to. Only the command goes, and only
 * by the mark and the start line that installer wrote; its files stay where they are and are named.
 * A link or any other program under that name belongs to somebody else and is left alone.
 *
 * Runs after the node's own installation is committed, so nothing here undoes or fails it.
 */
export async function retireEarlierCommand(input: {
  readonly homeDirectory?: string;
  readonly targetRoot?: string;
  readonly say?: (line: string) => void;
}): Promise<string | null> {
  const say = input.say ?? console.error;
  const command = path.join(
    underNodeRoot(
      path.resolve(input.targetRoot ?? '/'),
      path.resolve(input.homeDirectory ?? homedir()),
    ),
    '.local/bin/devkit',
  );
  try {
    const entry = await lstatOrNull(command);
    if (!entry?.isFile() || entry.size > COMMAND_BYTES) return null;
    const text = await readBoundedRegularFile(command, COMMAND_BYTES);
    const files = STARTS_EARLIER_PACKAGE.exec(text)?.[1];
    if (files === undefined || !text.split('\n').includes(EARLIER_INSTALLER_MARK))
      return null;
    await unlink(command);
    say(
      `→ removed ${command}, the command of an earlier installation: a terminal found it before the devkit of this node. Its files stay in ${files}/package`,
    );
    return command;
  } catch (error) {
    say(
      `! ${command} was not checked for an earlier installation: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}
