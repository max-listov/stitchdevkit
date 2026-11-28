/*
 * What `systemctl show` prints: `Name=value` lines, one per property, and a blank line between
 * units when several are asked for. The keys are systemd's fixed vocabulary, so this is the
 * parse of a structured output, not of a message; it still lives here so there is one reader
 * of it. A property listed twice keeps every value (a unit can carry several `ExecStart=`),
 * and `scalarProperty` answers only for a property stated exactly once.
 *
 * What `systemctl` says on stderr when a command fails is not parsed anywhere: callers ask
 * `show --property=LoadState` for the state instead of reading a refusal.
 */

/** One unit's properties, every value of each. */
export function parseProperties(stdout: string): Map<string, string[]> {
  const properties = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1);
    const values = properties.get(name);
    if (values) values.push(value);
    else properties.set(name, [value]);
  }
  return properties;
}

/** Several units' properties, one record per blank-line-separated block. */
export function parsePropertyRecords(stdout: string): Map<string, string[]>[] {
  const records: Map<string, string[]>[] = [];
  let current = new Map<string, string[]>();
  for (const line of stdout.split('\n')) {
    if (line === '') {
      if (current.size > 0) records.push(current);
      current = new Map();
      continue;
    }
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1);
    const values = current.get(name);
    if (values) values.push(value);
    else current.set(name, [value]);
  }
  if (current.size > 0) records.push(current);
  return records;
}

/** The value of a property stated exactly once, or `undefined`. */
export function scalarProperty(
  properties: Map<string, string[]>,
  name: string,
): string | undefined {
  const values = properties.get(name);
  return values?.length === 1 ? values[0] : undefined;
}
