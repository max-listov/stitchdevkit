import { z } from 'zod';

/*
 * The values that repeat across wire and disk contracts, named once. A digest, a git object name
 * and an instant are written into receipts, journals, requests and answers by every package. A
 * rule spelled inline in each contract is a private copy of it, and a change to the rule reaches
 * only the copies someone found. `test/zod-schemas-are-written-one-way.test.ts` refuses the inline
 * spelling of these values in the source of the packages, so the rule lives here.
 *
 * Every schema accepts a string and returns it unchanged: there is no transform and no case
 * folding, because a digest or a revision is compared as text and an upper-case spelling would be a
 * second name for the same value. `.optional()`, `.nullable()` and `.default()` stay at the use
 * site: whether a value may be absent is the contract's decision, not the primitive's.
 */

/** A SHA-256 digest: exactly 64 lower-case hexadecimal characters, no prefix, no trailing newline. */
export const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** A git object name in its 40-character form: lower-case hexadecimal, no abbreviation. */
export const GitShaSchema = z.string().regex(/^[0-9a-f]{40}$/);

/** An instant in UTC, `2026-10-06T04:28:00Z`: optional fractional seconds, always the `Z` suffix. */
export const UtcInstantSchema = z.iso.datetime();

/** An instant that names its own offset, `2026-10-06T11:28:00+07:00`; `Z` is accepted too. */
export const OffsetInstantSchema = z.iso.datetime({ offset: true });

/** Whether `value` is a SHA-256 digest: the same answer as `Sha256HexSchema`, for a name or a filter. */
export const isSha256Hex = (value: string): boolean =>
  Sha256HexSchema.safeParse(value).success;

/** Whether `value` is a 40-character git object name: the same answer as `GitShaSchema`. */
export const isGitSha = (value: string): boolean => GitShaSchema.safeParse(value).success;

export type GitSha = z.infer<typeof GitShaSchema>;

export type OffsetInstant = z.infer<typeof OffsetInstantSchema>;

export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

export type UtcInstant = z.infer<typeof UtcInstantSchema>;
