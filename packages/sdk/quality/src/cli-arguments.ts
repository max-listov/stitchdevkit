/*
 * One pass over argv with a flag registry. Listing every flag in two conditions meant a
 * fourth flag needed edits in both branches, and a forgotten one silently misfiled a path
 * as a flag value or the reverse.
 */
const FLAGS = [
  '--participant',
  '--participant-policy',
  '--project',
  '--report',
  '--fields',
  '--keys',
  '--backlog-roots',
  '--documentation-roots',
  '--repository-key',
  '--raw-artifact-registry',
  '--require',
  '--write-stages',
  '--epochs-dir',
  '--now',
  '--declaration',
  '--id-prefix',
  '--index',
  '--pages',
  '--trace',
  '--root',
  '--source',
  '--private-keys',
  '--private-names',
];
/* Valueless switches; listed apart so a flag expecting a value never eats one. */
const SWITCHES = [
  '--write',
  '--help',
  '--completed',
  '--created',
  '--audit-participants',
  '--due',
  '--fresh',
  '--json',
  '--sample',
  '--schemas',
  '--staged',
];

type ParsedArguments =
  | { status: 'parsed'; options: Map<string, string>; paths: string[] }
  | { status: 'refused'; message: string };

/** Split argv into flag values, switches and paths; a flag missing a value or followed by a switch is refused. */
export function parseArguments(argv: readonly string[]): ParsedArguments {
  const options = new Map<string, string>();
  const paths: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === undefined) continue;
    if (SWITCHES.includes(value)) {
      options.set(value, '');
    } else if (FLAGS.includes(value)) {
      const argument = argv[index + 1];
      if (argument === undefined || SWITCHES.includes(argument)) {
        return { status: 'refused', message: `${value} requires a value` };
      }
      options.set(value, argument);
      index += 1;
    } else {
      paths.push(value);
    }
  }
  return { status: 'parsed', options, paths };
}
