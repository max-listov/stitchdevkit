/*
 * What `nginx -t` prints when the configuration does not pass.
 *
 * Every diagnostic that names a place ends in ` in <file>:<line>` after its `[emerg]` (or
 * `[alert]`, `[crit]`) tag; the trailing `configuration file <main> test failed` line names
 * only the entry file and says nothing about who broke it. A caller that must know whose
 * fragment is at fault asks which files the diagnostics point into. This is the only place
 * that reads that text.
 */

/** The files nginx's diagnostics point into, in the order it reported them. */
export function parseNginxTestFailure(output: string): { files: string[] } {
  const files: string[] = [];
  for (const line of output.split('\n')) {
    const file = /^nginx: \[(?:emerg|alert|crit)\].* in (\/\S+):\d+\s*$/.exec(line)?.[1];
    if (file !== undefined) files.push(file);
  }
  return { files };
}
