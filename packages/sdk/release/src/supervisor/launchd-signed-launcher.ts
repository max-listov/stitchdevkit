import { sha256Hex } from '../../../src/canonical-json.ts';
import { parsePlistDict } from '../desktop/plist.ts';
import {
  LaunchdPlistRefusal,
  type ManagedLaunchdLauncher,
  stampManagedLaunchdPlist,
  unstampManagedLaunchdPlist,
} from './launchd-managed-plist.ts';

/*
 * A LaunchAgent of `devkit process` or `devkit dev` written before its jobs were started through
 * the signed launcher runs its command directly, so macOS files the job, its Login Items row and
 * the permissions its children ask for under the interpreter. Such a plist is moved to the
 * launcher in place: the launcher goes before the command and `AssociatedBundleIdentifiers` names
 * the bundle, every other byte stays, and the ownership marker is stamped again over the new body.
 * One written while the launcher stood at its previous place has that path replaced the same way.
 */

/** How a LaunchAgent starts its command, judged against the signed launcher. */
export type LaunchdJobLaunch =
  | { readonly launch: 'signed' }
  | { readonly launch: 'direct'; readonly program: string }
  | { readonly launch: 'previous'; readonly program: string }
  | { readonly launch: 'mismatched'; readonly reason: string };

type PlistEntry = NonNullable<ReturnType<ReturnType<typeof parsePlistDict>['get']>>;

/** Whether two plist values are the same value, containers compared member by member. */
function samePlistValue(
  left: PlistEntry | undefined,
  right: PlistEntry | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.kind === 'array' && right.kind === 'array')
    return (
      left.items.length === right.items.length &&
      left.items.every((item, index) => samePlistValue(item, right.items[index]))
    );
  if (left.kind === 'dict' && right.kind === 'dict')
    return (
      left.entries.size === right.entries.size &&
      [...left.entries].every(([key, value]) =>
        samePlistValue(value, right.entries.get(key)),
      )
    );
  return JSON.stringify(left) === JSON.stringify(right);
}

function strings(value: PlistEntry | undefined): string[] | null {
  if (value?.kind !== 'array') return null;
  const found: string[] = [];
  for (const item of value.items) {
    if (item.kind !== 'string') return null;
    found.push(item.value);
  }
  return found;
}

/**
 * Whether the plist body `xml` starts its command through `launcher` under the launcher's bundle
 * (`signed`), does so with the launcher at its previous place (`previous`), runs it with no launcher
 * and no association (`direct`), or is anything between:
 * an association with no signed program before it, or the launcher under another identifier.
 */
export function launchdJobLaunch(
  xml: string,
  launcher: ManagedLaunchdLauncher,
): LaunchdJobLaunch {
  const dict = parsePlistDict(xml);
  if (dict.has('Program')) {
    return {
      launch: 'mismatched',
      reason: 'Program overrides the executable in ProgramArguments',
    };
  }
  const program = strings(dict.get('ProgramArguments'));
  const associated = dict.has('AssociatedBundleIdentifiers')
    ? strings(dict.get('AssociatedBundleIdentifiers'))
    : [];
  if (program === null || program.length === 0 || associated === null)
    return {
      launch: 'mismatched',
      reason: 'ProgramArguments or AssociatedBundleIdentifiers is not a list of strings',
    };
  const first = program[0] ?? '';
  const startsLauncher = first === launcher.executable;
  if (
    startsLauncher &&
    associated.length === 1 &&
    associated[0] === launcher.bundleIdentifier
  )
    return { launch: 'signed' };
  if (
    first === launcher.previousExecutable &&
    associated.length === 1 &&
    associated[0] === launcher.bundleIdentifier
  )
    return { launch: 'previous', program: first };
  if (launcher.ownsCommand && !startsLauncher)
    return { launch: 'mismatched', reason: 'The application does not own this command' };
  if ((!startsLauncher || launcher.ownsCommand) && associated.length === 0)
    return { launch: 'direct', program: first };
  if (!startsLauncher)
    return {
      launch: 'mismatched',
      reason: `AssociatedBundleIdentifiers names ${associated.join(', ')}, but the job starts ${first}, not the signed launcher ${launcher.executable}`,
    };
  return {
    launch: 'mismatched',
    reason: `the job starts the signed launcher under AssociatedBundleIdentifiers [${associated.join(', ')}], not [${launcher.bundleIdentifier}]`,
  };
}

/** Only coherent signed jobs, at either place, and earlier direct jobs may be reconciled or migrated. */
export function requireConsistentLaunchdJob(
  xml: string,
  launcher: ManagedLaunchdLauncher,
) {
  const launch = launchdJobLaunch(xml, launcher);
  if (launch.launch === 'mismatched')
    throw new LaunchdPlistRefusal('launchd-plist-invalid', launch.reason);
  return launch;
}

function xmlText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Put `launcher` before the command of a directly started plist body and name its bundle. */
function signedBody(body: string, launcher: ManagedLaunchdLauncher): string {
  const programs = '    <key>ProgramArguments</key>\n    <array>\n';
  const label = / {4}<key>Label<\/key>\n {4}<string>[^<]*<\/string>\n/u.exec(body);
  if (body.split(programs).length !== 2 || label === null)
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'the plist is not laid out as StitchDevKit renders it, so its command cannot be moved to the signed launcher in place',
    );
  const association = `    <key>AssociatedBundleIdentifiers</key>\n    <array>\n      <string>${xmlText(launcher.bundleIdentifier)}</string>\n    </array>\n`;
  const afterLabel = label.index + label[0].length;
  const withAssociation =
    body.slice(0, afterLabel) + association + body.slice(afterLabel);
  if (launcher.ownsCommand) return withAssociation;
  return withAssociation.replace(
    programs,
    `${programs}      <string>${xmlText(launcher.executable)}</string>\n`,
  );
}

/** Name the launcher where it stands now in a plist body that starts it at its previous place. */
function relocatedBody(body: string, launcher: ManagedLaunchdLauncher, from: string) {
  const line = (executable: string) =>
    `    <key>ProgramArguments</key>\n    <array>\n      <string>${xmlText(executable)}</string>\n`;
  if (body.split(line(from)).length !== 2)
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'the plist is not laid out as StitchDevKit renders it, so its launcher cannot be replaced in place',
    );
  return body.replace(line(from), () => line(launcher.executable));
}

/**
 * An owned plist moved to the signed launcher, or `signed` when it already is. The command, its
 * arguments, environment, logs and schedule are kept byte for byte; a plist whose launch is
 * neither signed, at either place, nor direct is refused with the reason, never rewritten.
 */
export function signOwnedLaunchdPlist(
  contents: string,
  kind: 'quick-run' | 'dev-stand',
  launcher: ManagedLaunchdLauncher,
):
  | { status: 'signed' }
  | { status: 'migrated'; contents: string; contentSha256: string } {
  const owned = unstampManagedLaunchdPlist(contents, kind);
  if (owned === null)
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'the plist is not owned by StitchDevKit, so it is not moved to the signed launcher',
    );
  const launch = requireConsistentLaunchdJob(owned.body, launcher);
  if (launch.launch === 'signed') return { status: 'signed' };
  const relocated = launch.launch === 'previous';
  const body = relocated
    ? relocatedBody(owned.body, launcher, launch.program)
    : signedBody(owned.body, launcher);
  const before = parsePlistDict(owned.body);
  const after = parsePlistDict(body);
  const kept = [...before.keys()].filter((key) => key !== 'ProgramArguments');
  if (
    launchdJobLaunch(body, launcher).launch !== 'signed' ||
    JSON.stringify(
      strings(after.get('ProgramArguments'))?.slice(launcher.ownsCommand ? 0 : 1),
    ) !==
      JSON.stringify(strings(before.get('ProgramArguments'))?.slice(relocated ? 1 : 0)) ||
    kept.some((key) => !samePlistValue(before.get(key), after.get(key)))
  )
    throw new LaunchdPlistRefusal(
      'launchd-plist-invalid',
      'moving the command to the signed launcher would change more than the launcher and its association',
    );
  const stamped = stampManagedLaunchdPlist(body, kind, owned.metadata);
  return {
    status: 'migrated',
    contents: stamped.contents,
    contentSha256: sha256Hex(stamped.contents),
  };
}
