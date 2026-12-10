/*
 * What `systemd-analyze security <unit>` says about a unit's sandbox.
 *
 * The table it prints has one row per check: a mark (`✓` held, `✗` missing, `-` not applicable),
 * the setting, a description, and the exposure the missing setting adds. The last line gives the
 * unit's overall exposure on systemd's scale (0 is fully confined, 10 is not confined at all) and
 * the word systemd puts on it. `--json` gives the rows without the overall number, so this reads
 * the table. This is the only place that reads that text.
 */

export interface SystemdSecurityReading {
  /** systemd's overall exposure, 0.0 to 10.0. */
  exposure: number;
  /** systemd's word for it: `OK`, `MEDIUM`, `EXPOSED`, `UNSAFE` (and `SAFE`, `PERFECT`). */
  rating: string;
  /** The checks that are not held, the ones that add the most first. */
  weakenedBy: { setting: string; exposure: number }[];
}

const OVERALL = /Overall exposure level for \S+: (\d+(?:\.\d+)?) ([A-Z]+)/u;
const MISSING_ROW = /^✗ (\S+)\s.*?\s(\d+(?:\.\d+)?)\s*$/u;

/** The reading, or `null` when the text carries no overall exposure line. */
export function parseSystemdSecurity(stdout: string): SystemdSecurityReading | null {
  const overall = OVERALL.exec(stdout);
  if (!overall?.[1] || !overall[2]) return null;
  const weakenedBy = stdout.split('\n').flatMap((line) => {
    const row = MISSING_ROW.exec(line.trimEnd());
    return row?.[1] && row[2] ? [{ setting: row[1], exposure: Number(row[2]) }] : [];
  });
  return {
    exposure: Number(overall[1]),
    rating: overall[2],
    weakenedBy: weakenedBy
      .filter((entry) => entry.exposure > 0)
      .sort((a, b) => b.exposure - a.exposure || a.setting.localeCompare(b.setting)),
  };
}
