import path from 'node:path';
import type { RuntimePlatformOwner } from '../../contract/runtime-attribution.ts';
import { parseLaunchdServiceState } from '../../supervisor/launchd-service-state.ts';

/*
 * The sealed system volume, as a program path sees it. `/usr/local` is the one
 * part of `/usr` a person writes to, so it is not the volume.
 */
function onSystemVolume(file: string): boolean {
  if (file.startsWith('/usr/local/')) return false;
  return ['/System/', '/usr/', '/bin/', '/sbin/', '/Library/Apple/'].some((root) =>
    file.startsWith(root),
  );
}

/* `key = value` at the job's own level, the first time it is printed. */
function printedValue(printed: string, key: string): string | undefined {
  const match = new RegExp(`^\\t${key.replace(' ', '\\s')} = (.+)$`, 'm').exec(printed);
  const value = match?.[1]?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

/**
 * Whose a launchd job is, from what launchd itself prints about it.
 *
 * A plist named after its label on the system volume is the fast answer and is
 * asked first, by a file check. This one covers the jobs that answer misses, and
 * it reads two lines of `launchctl print <domain>/<label>`:
 *
 * - `path` — the plist the job was loaded from. A job loaded from a plist on the
 *   system volume is the platform's whatever its label says: `com.apple.Dock.agent`
 *   is defined by `com.apple.Dock.plist`, so a file named after the label is not
 *   there to be found.
 * - `program` — what it runs. A job with no plist whose program is on the system
 *   volume was made by the OS; nothing else can put a program there.
 *
 * A job with no plist whose program is inside an application bundle elsewhere is
 * the one launchd made when a person opened that application: its label carries
 * a pid and changes with every launch, and what stays is the bundle. That is
 * `macos-application`, with the bundle id launchd printed. A job loaded from a
 * plist outside the system volume is an installed product and gets no evidence.
 */
export function launchdJobPlatform(printed: string): RuntimePlatformOwner | null {
  const { plist, program } = parseLaunchdServiceState(printed);
  if (plist?.startsWith('/')) {
    if (onSystemVolume(plist))
      return { evidence: 'macos-system-volume', packages: [], path: plist };
    return null;
  }
  if (program === null || !program.startsWith('/')) return null;
  const bundle = /^(\/.+?\.app)\/Contents\//.exec(program)?.[1];
  const bundleId = printedValue(printed, 'bundle id');
  if (onSystemVolume(program))
    return {
      evidence: 'macos-system-volume',
      packages: bundleId ? [bundleId] : [],
      path: bundle ?? program,
    };
  if (bundle === undefined || bundleId === undefined) return null;
  return {
    evidence: 'macos-application',
    packages: [bundleId],
    path: path.normalize(bundle),
  };
}

/** The program a job runs, as launchd printed it; `null` when it printed none. */
export function launchdJobProgram(printed: string): string | null {
  const { program } = parseLaunchdServiceState(printed);
  return program?.startsWith('/') ? program : null;
}
