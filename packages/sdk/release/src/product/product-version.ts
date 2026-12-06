import { z } from 'zod';
import {
  compareSemanticVersions,
  SemanticVersionSchema,
} from '../../../src/semantic-version.ts';

const CALENDAR_VERSION =
  /^([1-9]\d{3})\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])\.([1-9]\d*)$/;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isCalendarDate(version: string): boolean {
  const match = CALENDAR_VERSION.exec(version);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= (days[month - 1] ?? 0);
}

export const CalendarVersionSchema = z
  .string()
  .regex(CALENDAR_VERSION, 'calendar version must be YYYY.MM.DD.N with a positive N')
  .refine(isCalendarDate, 'calendar version must contain a real Gregorian date');

/** Default calendar version time zone across all products: release dates are UTC identifiers, independent of where an operator lives. */
export const DEFAULT_CALENDAR_VERSION_TIME_ZONE = 'UTC';

const CalendarTimeZoneSchema = z
  .string()
  .min(1)
  .refine((value) => {
    // tolerates: a time zone the runtime does not know; the refinement answers invalid and the schema reports its message.
    try {
      new Intl.DateTimeFormat('en', { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, 'calendar version timeZone must be a valid IANA time zone');

const ProductVersionStrategyShape = {
  kind: z.literal('calendar'),
  timeZone: CalendarTimeZoneSchema.default(DEFAULT_CALENDAR_VERSION_TIME_ZONE),
};

export const ProductVersionStrategySchema = z.strictObject(ProductVersionStrategyShape);
export const RecordedProductVersionStrategySchema = z.object(ProductVersionStrategyShape);
export type ProductVersionStrategy = z.infer<typeof ProductVersionStrategySchema>;

export const ProductVersionSchema = z.union([
  SemanticVersionSchema,
  CalendarVersionSchema,
]);

/**
 * What the publications of one unit must share: the scheme of their versions. A calendar version
 * and a semantic one cannot be ordered against each other, so a unit does not switch between them.
 * The time zone is not part of it: `YYYY.MM.DD.N` orders the same whichever zone chose the date, so
 * a product whose owner moved declares the new zone and its next release carries on; a version
 * that would fall behind the last published one is refused (`planCalendarVersion`,
 * `product-version-must-increase`).
 */
export function productVersionStrategyKey(
  strategy: ProductVersionStrategy | undefined,
): string {
  return strategy ? strategy.kind : 'semantic';
}

export function parseProductVersion(
  version: string,
  strategy: ProductVersionStrategy | undefined,
): string {
  return strategy
    ? CalendarVersionSchema.parse(version)
    : SemanticVersionSchema.parse(version);
}

export function compareProductVersions(
  left: string,
  right: string,
  strategy: ProductVersionStrategy | undefined,
): number {
  if (!strategy) return compareSemanticVersions(left, right);
  const a = CalendarVersionSchema.parse(left).split('.').map(BigInt);
  const b = CalendarVersionSchema.parse(right).split('.').map(BigInt);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] === b[index]) continue;
    return (a[index] ?? 0n) > (b[index] ?? 0n) ? 1 : -1;
  }
  return 0;
}

/** Plans a value from an explicit instant; callers persist it before prepare/retry. Defaults to UTC when `timeZone` is omitted. */
export function planCalendarVersion(input: {
  timeZone?: string;
  instant: Date;
  existingVersions: readonly string[];
}): string {
  const strategy = ProductVersionStrategySchema.parse({
    kind: 'calendar',
    ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
  });
  if (!Number.isFinite(input.instant.getTime()))
    throw new Error('invalid-release-instant');
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: strategy.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(input.instant);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value;
  const date = `${read('year')}.${read('month')}.${read('day')}`;
  /*
   * A zone west of the one that dated the last release can name a day that is already over. The
   * version would then sort below the published one, so it is refused here, before a manifest is
   * written, rather than as a publication that does not increase.
   */
  const latest = input.existingVersions.reduce<string | null>(
    (highest, version) =>
      highest === null || compareProductVersions(version, highest, strategy) > 0
        ? version
        : highest,
    null,
  );
  if (
    latest !== null &&
    compareProductVersions(`${date}.1`, latest, strategy) < 0 &&
    !latest.startsWith(`${date}.`)
  )
    throw new Error(
      `product-version-behind-published: ${strategy.timeZone} dates this release ${date}, before the last published ${latest}; a calendar version does not go back, so release again once ${strategy.timeZone} reaches ${latest.split('.').slice(0, 3).join('.')}`,
    );
  const sequence = input.existingVersions.reduce((maximum, version) => {
    const parsed = CalendarVersionSchema.parse(version);
    if (!parsed.startsWith(`${date}.`)) return maximum;
    const current = BigInt(parsed.split('.')[3] ?? '0');
    return current > maximum ? current : maximum;
  }, 0n);
  return CalendarVersionSchema.parse(`${date}.${sequence + 1n}`);
}

export type CalendarVersion = z.infer<typeof CalendarVersionSchema>;
