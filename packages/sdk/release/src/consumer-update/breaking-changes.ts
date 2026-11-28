import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { compareSemanticVersions } from '../../../src/semantic-version.ts';

/** The register of what a consumer changes between versions; it ships at the package root. */
export const CONSUMER_BREAKING_CHANGES_FILE = 'CONSUMER_BREAKING_CHANGES.md';

const ConsumerChangeEntrySchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  text: z.string(),
});

export type ConsumerChangeEntry = z.infer<typeof ConsumerChangeEntrySchema>;

/**
 * What changes for this consumer between the installed version and the target, as the target's
 * own register says it. `entries` is `null` when the target package ships no register.
 */
export const ConsumerChangesSchema = z.strictObject({
  installed: z.string().nullable(),
  target: z.string().min(1),
  entries: z.array(ConsumerChangeEntrySchema).nullable(),
});
export type ConsumerChanges = z.infer<typeof ConsumerChangesSchema>;

/**
 * The entries `## from → to` whose `to` lies after `installed` and up to `target`, newest first,
 * each with its text as written. What an entry means is the register's prose, read by the operator:
 * the reader selects by version and never by what the text says.
 */
export function consumerChangesBetween(
  register: string,
  installed: string | null,
  target: string,
): ConsumerChangeEntry[] {
  if (installed === null) return [];
  const entries: ConsumerChangeEntry[] = [];
  const sections = register.split(/^## /m).slice(1);
  for (const section of sections) {
    const [heading = '', ...body] = section.split('\n');
    const match = heading.match(/^(\d+\.\d+\.\d+) → (\d+\.\d+\.\d+)\s*$/);
    if (!match?.[1] || !match[2]) continue;
    const to = match[2];
    if (
      compareSemanticVersions(to, installed) <= 0 ||
      compareSemanticVersions(to, target) > 0
    )
      continue;
    const text = body.join('\n').split(/^# /m)[0]?.trim();
    if (!text) continue;
    entries.push({ from: match[1], to, text });
  }
  return entries;
}

/** Read the register a package ships and select what changes between the two versions. */
export async function readConsumerChanges(input: {
  packageRoot: string;
  installed: string | null;
  target: string;
}): Promise<ConsumerChanges> {
  /* A target released before the register shipped carries none; an unreadable one is an error. */
  const register = await orNullWhenAbsent(() =>
    readFile(path.join(input.packageRoot, CONSUMER_BREAKING_CHANGES_FILE), 'utf8'),
  );
  return {
    installed: input.installed,
    target: input.target,
    entries:
      register === null
        ? null
        : consumerChangesBetween(register, input.installed, input.target),
  };
}

/** The lines an operator reads: where the consumer goes, and what it has to change on the way. */
export function describeConsumerChanges(changes: ConsumerChanges): string {
  const route = `${changes.installed ?? 'not installed'} → ${changes.target}`;
  if (changes.installed === null) return `${route}: first installation`;
  if (changes.entries === null)
    return `${route}: the target version ships no register of consumer changes; ${CONSUMER_BREAKING_CHANGES_FILE} ships in the stitchdevkit package from 0.241.9 and lists every version up to its own`;
  if (changes.entries.length === 0) return `${route}: the register names no change`;
  return [
    `${route}: what the register says changes`,
    ...changes.entries.map(
      (entry) => `\n## ${entry.from} → ${entry.to}\n\n${entry.text}`,
    ),
  ].join('\n');
}
