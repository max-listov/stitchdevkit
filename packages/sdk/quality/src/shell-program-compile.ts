/*
 * What a line of shell says about compiling a program. Shell is read by its words and never run, so
 * only what is written out in one file counts.
 */

/** `bun build … --compile`, with Bun called by its name, a path or a variable named after it. */
const COMPILE_COMMAND =
  /(?:\bbun|\$\{?\w*BUN\w*\}?)["']?\s+(?:-\S+\s+)*build\b[^;&|\n]*\s--compile\b/i;
const ASSIGNMENT = /\b(\w+)=([^\n]*)/g;
const CHANGES_FOLDER = /(?:^|[;&|({\s])cd\s+(?:--\s+)?["']?([^;&|\n]*)/g;
const VARIABLE = /\$\{?(\w+)\}?/g;
const TEMPORARY_PLACE = /^(?:["']?\$\(\s*mktemp\b|\$\{?TMPDIR\b|\/tmp(?:\/|["'\s]|$))/;
const OUTPUT_FOLDER = /(?:^|[/\s"'])(?:node_modules|dist)(?:[/\s"')]|$)/;

/**
 * Where a build may leave its half-made file. `output` is a folder of the project that Git ignores.
 * `temporary` is outside the project, and a program compiled there names the home folder of its
 * builder: Bun writes the modules by their paths from the working directory.
 */
export type BuildPlace = 'output' | 'temporary';

/** The place a written path leads to, when its words say so. */
export function placeOfPath(path: string): BuildPlace | undefined {
  if (OUTPUT_FOLDER.test(path)) return 'output';
  return TEMPORARY_PLACE.test(path) ? 'temporary' : undefined;
}

/** A command broken over lines with `\` is one command. */
const joined = (text: string) => text.replace(/\\\n/g, '  ');

export function compilesProgram(text: string): boolean {
  return COMPILE_COMMAND.test(joined(text));
}

/** Where the last `cd` of a text goes, with the variables the text itself gives a value. */
export function placeOfShell(text: string): BuildPlace | undefined {
  const last = [...text.matchAll(CHANGES_FOLDER)].at(-1)?.[1];
  if (last === undefined) return undefined;
  const values = new Map(
    [...text.matchAll(ASSIGNMENT)].map(([, name, value]) => [name, value]),
  );
  return placeOfPath(
    last.replace(VARIABLE, (written, name: string) => values.get(name) ?? written),
  );
}
