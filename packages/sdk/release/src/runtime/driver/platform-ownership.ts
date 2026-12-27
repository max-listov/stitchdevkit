import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CommandOutcome, runFiniteCommand } from '../../../../src/command.ts';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import type { RuntimePlatformOwner } from '../../contract/runtime-attribution.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';

/**
 * Which package, if any, installed each of these files.
 *
 * Asked of the package manager's own database in one call, because a node lists two
 * hundred units and a question per unit is two hundred processes. A file the answer
 * does not name is not a package's: a unit written by hand into `/usr/lib/systemd/`
 * stays `unknown`, which is the point of asking rather than reading directory names.
 */
export type PlatformPackageOwner = (
  files: readonly string[],
  signal: AbortSignal,
) => Promise<ReadonlyMap<string, RuntimePlatformOwner>>;

/* `dpkg-query -S` takes patterns, so a path that could be read as one is not asked. */
const PATTERN_CHARACTER = /[*?[\]\\]/;

/**
 * dpkg, with the one aliasing it does not do itself.
 *
 * On a merged-/usr system `/lib` is a link to `usr/lib`, and systemd reports the
 * `/usr/lib/...` spelling while dpkg recorded whichever spelling the package shipped:
 * measured on a live node, `rsyslog`'s `dmesg.service` answers only as
 * `/lib/systemd/system/dmesg.service`. So both spellings are asked — and only when
 * this machine's `/lib` really resolves to `/usr/lib`; elsewhere they are two files.
 */
export function createDpkgPackageOwner(input: {
  command: typeof runFiniteCommand;
  dpkgQuery?: string;
  libIsUsrLib?: () => Promise<boolean>;
}): PlatformPackageOwner {
  const libIsUsrLib =
    input.libIsUsrLib ??
    (async () => {
      // tolerates: a /lib that cannot be resolved; it is not assumed to be /usr/lib, so no package is attributed through it.
      try {
        return (await realpath('/lib')) === '/usr/lib';
      } catch {
        return false;
      }
    });
  return async (files, signal) => {
    const owners = new Map<string, RuntimePlatformOwner>();
    const asked = new Map<string, string>();
    const merged = await libIsUsrLib();
    for (const file of new Set(files)) {
      if (!path.isAbsolute(file) || PATTERN_CHARACTER.test(file)) continue;
      asked.set(file, file);
      if (merged && file.startsWith('/usr/lib/'))
        asked.set(file.slice('/usr'.length), file);
    }
    if (asked.size === 0) return owners;
    let result: CommandOutcome;
    try {
      result = await input.command({
        argv: [input.dpkgQuery ?? '/usr/bin/dpkg-query', '-S', '--', ...asked.keys()],
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      });
    } catch {
      return owners;
    }
    /* 1 is «some path is nobody's», which is an answer; anything above is not. */
    if (result.exitCode === null || result.exitCode > 1) return owners;
    for (const line of hostOutputText(result, 'stdout').split('\n')) {
      if (line.startsWith('diversion ')) continue;
      const at = line.lastIndexOf(': ');
      if (at <= 0) continue;
      const file = asked.get(line.slice(at + 2).trim());
      if (file === undefined) continue;
      const packages = line
        .slice(0, at)
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0)
        .slice(0, 16);
      if (packages.length > 0)
        owners.set(file, { evidence: 'dpkg-package', packages, path: file });
    }
    return owners;
  };
}

/**
 * A launchd job the operating system defines, found where only it can put one.
 *
 * `/System` is the sealed system volume: no installer, root included, writes a
 * plist there. A job whose definition is there is the platform's; one defined in
 * `/Library` or a user's `Library` is somebody's product, `com.apple.` or not.
 */
export type MacosSystemJob = (label: string) => Promise<RuntimePlatformOwner | null>;

export function createMacosSystemJob(input?: { systemRoot?: string }): MacosSystemJob {
  const root = input?.systemRoot ?? '/System/Library';
  return async (label) => {
    if (!/^[A-Za-z0-9._-]+$/.test(label)) return null;
    for (const directory of ['LaunchDaemons', 'LaunchAgents']) {
      const file = path.join(root, directory, `${label}.plist`);
      /* A label not defined in this directory may be defined in the next; a directory that cannot be read raises. */
      if ((await orNullWhenAbsent(() => stat(file)))?.isFile())
        return { evidence: 'macos-system-volume', packages: [], path: file };
    }
    return null;
  };
}
