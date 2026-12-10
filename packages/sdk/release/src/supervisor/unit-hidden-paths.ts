import path from 'node:path';

/*
 * A unit is told about paths — where it runs, what it executes, the files it reads its environment
 * from, the directories it writes — and its own sandbox can hide some of them: `PrivateTmp=` mounts
 * an empty `/tmp` and `/var/tmp` for the unit alone, so a release root there is not the release root
 * the release wrote, and the unit fails at `CHDIR` or `EXEC` about a file that is on the disk.
 *
 * Rendering is pure and says nothing about where a unit will run; only writing it into the host's
 * systemd makes "systemd will hide this path" true. So every writer of a unit into the host's unit
 * directory reads the unit it is about to write and refuses it here, before the first byte lands.
 */

/** The host's unit directories: a unit written anywhere else is a file, not a unit systemd starts. */
const HOST_UNIT_DIRECTORIES = ['/etc/systemd/system', '/run/systemd/system'];

export function isHostSystemdUnitDirectory(directory: string): boolean {
  return HOST_UNIT_DIRECTORIES.includes(path.resolve(directory));
}

/** A path a unit needs lies where its own sandbox hides it. */
export class UnitPathHiddenByIsolationRefusal extends Error {
  readonly code = 'unit-path-hidden-by-isolation';
  constructor(
    readonly unit: string,
    readonly field: string,
    readonly target: string,
    readonly directive: string,
    readonly hiddenRoot: string,
  ) {
    super(
      `unit-path-hidden-by-isolation: ${unit} ${field} ${target} is under ${hiddenRoot}, which ${directive} replaces with an empty directory of the unit's own, so the unit would not find it when it starts; nothing was written. Place it outside ${hiddenRoot}`,
    );
    this.name = 'UnitPathHiddenByIsolationRefusal';
  }
}

export interface HiddenRoot {
  root: string;
  directive: string;
}

/** The places the unit's own directives hide from it. */
export function hiddenRootsOf(contents: string): HiddenRoot[] {
  const privateTmp = directiveValues(contents, 'PrivateTmp').at(-1);
  if (privateTmp === undefined || !/^(?:true|yes|on|1|disconnected)$/iu.test(privateTmp))
    return [];
  const directive = `PrivateTmp=${privateTmp}`;
  return [
    { root: '/tmp', directive },
    { root: '/var/tmp', directive },
  ];
}

/** Refuses the first of `paths` that lies under one of `hidden`. */
export function refusePathsHiddenByIsolation(
  unit: string,
  paths: readonly { field: string; path: string }[],
  hidden: readonly HiddenRoot[],
): void {
  for (const { field, path: target } of paths) {
    const root = hidden.find(
      (entry) => target === entry.root || target.startsWith(`${entry.root}/`),
    );
    if (root)
      throw new UnitPathHiddenByIsolationRefusal(
        unit,
        field,
        target,
        root.directive,
        root.root,
      );
  }
}

/** The directives whose values are paths the unit reaches, and the words of each that are paths. */
const PATH_DIRECTIVES: Record<string, (words: string[]) => string[]> = {
  WorkingDirectory: (words) => words.map((word) => word.replace(/^[-~]/u, '')),
  EnvironmentFile: (words) => words.map((word) => word.replace(/^-/u, '')),
  ReadWritePaths: (words) => words.map((word) => word.replace(/^[-+]+/u, '')),
  ReadOnlyPaths: (words) => words.map((word) => word.replace(/^[-+]+/u, '')),
  BindPaths: (words) => words.map((word) => word.replace(/^-/u, '').split(':')[0] ?? ''),
  BindReadOnlyPaths: (words) =>
    words.map((word) => word.replace(/^-/u, '').split(':')[0] ?? ''),
  ExecStart: execWords,
  ExecStartPre: execWords,
  ExecStartPost: execWords,
  ExecStopPost: execWords,
  Environment: (words) => words.map((word) => word.slice(word.indexOf('=') + 1)),
  StandardOutput: (words) =>
    words.map((word) => word.replace(/^(?:append|file|truncate):/u, '')),
  StandardError: (words) =>
    words.map((word) => word.replace(/^(?:append|file|truncate):/u, '')),
};

function execWords(words: string[]): string[] {
  const [first = '', ...rest] = words;
  return [first.replace(/^[-@:+!]+/u, ''), ...rest];
}

/**
 * Refuses a unit, by its text, that names a path its own sandbox hides: the check every writer
 * into the host's unit directory makes before it writes.
 */
export function refuseUnitPathsHiddenFromIt(unit: string, contents: string): void {
  const hidden = hiddenRootsOf(contents);
  if (hidden.length === 0) return;
  const paths = Object.entries(PATH_DIRECTIVES).flatMap(([directive, pathsOf]) =>
    directiveValues(contents, directive).flatMap((value) =>
      pathsOf(unitWords(value))
        .filter((word) => word.startsWith('/'))
        .map((word) => ({ field: directive, path: word })),
    ),
  );
  refusePathsHiddenByIsolation(unit, paths, hidden);
}

function directiveValues(contents: string, directive: string): string[] {
  return contents.split('\n').flatMap((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith(`${directive}=`)
      ? [trimmed.slice(directive.length + 1)]
      : [];
  });
}

/** A value split the way systemd splits it: on blanks, with double-quoted words kept whole. */
function unitWords(value: string): string[] {
  const words: string[] = [];
  let word = '';
  let quoted = false;
  let started = false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index] ?? '';
    if (quoted && character === '\\') {
      word += value[index + 1] ?? '';
      index++;
    } else if (character === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/u.test(character)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += character;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/**
 * The check a writer makes before it writes `file`: a unit file bound for the host's unit
 * directory is refused when it names a path its own sandbox hides. A file written anywhere else is
 * not a unit the host's systemd starts, and passes.
 */
export function refuseHostUnitHidingItsPaths(
  file: string,
  contents: string | Uint8Array,
): void {
  if (!isHostSystemdUnitDirectory(path.dirname(file))) return;
  refuseUnitPathsHiddenFromIt(
    path.basename(file),
    typeof contents === 'string' ? contents : new TextDecoder().decode(contents),
  );
}
