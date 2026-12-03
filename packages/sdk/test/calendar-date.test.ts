import { describe, expect, test } from 'bun:test';
import {
  isValidCalendarDate,
  parseStrictIsoInstant,
  parseStrictUtcInstant,
  strictUtcMs,
} from '../src/calendar-date.ts';

describe('calendar-date strict validation', () => {
  test('isValidCalendarDate accepts real Gregorian dates including leap days and rejects impossible dates', () => {
    expect(isValidCalendarDate(2024, 2, 29)).toBe(true);
    expect(isValidCalendarDate(2000, 2, 29)).toBe(true);
    expect(isValidCalendarDate(2026, 2, 28)).toBe(true);
    expect(isValidCalendarDate(2026, 4, 30)).toBe(true);

    expect(isValidCalendarDate(2026, 2, 29)).toBe(false);
    expect(isValidCalendarDate(1900, 2, 29)).toBe(false);
    expect(isValidCalendarDate(2026, 2, 31)).toBe(false);
    expect(isValidCalendarDate(2026, 4, 31)).toBe(false);
    expect(isValidCalendarDate(2026, 0, 10)).toBe(false);
    expect(isValidCalendarDate(2026, 13, 10)).toBe(false);
    expect(isValidCalendarDate(2026, 1, 0)).toBe(false);
    expect(isValidCalendarDate(2026, 1, 32)).toBe(false);
    expect(isValidCalendarDate(-1, 1, 1)).toBe(false);
    expect(isValidCalendarDate(2026.5, 1, 1)).toBe(false);
  });

  test('strictUtcMs rejects rolled dates and out-of-range clock fields', () => {
    expect(strictUtcMs(2024, 2, 29, 23, 59, 59, 999)).toBe(
      Date.UTC(2024, 1, 29, 23, 59, 59, 999),
    );
    expect(strictUtcMs(2026, 2, 31, 0, 0, 0)).toBeUndefined();
    expect(strictUtcMs(2026, 2, 29, 0, 0, 0)).toBeUndefined();
    expect(strictUtcMs(2026, 10, 5, 24, 0, 0)).toBeUndefined();
    expect(strictUtcMs(2026, 10, 5, 10, 60, 0)).toBeUndefined();
    expect(strictUtcMs(2026, 10, 5, 10, 11, 60)).toBeUndefined();
    expect(strictUtcMs(2026, 10, 5, 10, 11, 12, 1000)).toBeUndefined();
  });

  test('parseStrictUtcInstant accepts valid precisions and rejects impossible dates', () => {
    expect(parseStrictUtcInstant('2024-02-29T06:10Z')).toBe(
      Date.UTC(2024, 1, 29, 6, 10, 0, 0),
    );
    expect(parseStrictUtcInstant('2024-02-29T06:10:05Z')).toBe(
      Date.UTC(2024, 1, 29, 6, 10, 5, 0),
    );
    expect(parseStrictUtcInstant('2024-02-29T06:10:05.5Z')).toBe(
      Date.UTC(2024, 1, 29, 6, 10, 5, 500),
    );
    expect(parseStrictUtcInstant('2024-02-29T06:10:05.123456Z')).toBe(
      Date.UTC(2024, 1, 29, 6, 10, 5, 123),
    );

    for (const invalid of [
      '2026-02-31T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '2026-00-10T00:00:00Z',
      '2026-13-10T00:00:00Z',
      '2026-10-05T24:00:00Z',
      '2026-10-05T10:60:00Z',
      '2026-10-05T10:11:60Z',
      '2026-10-05T10:11:12+00:00',
    ]) {
      expect(parseStrictUtcInstant(invalid)).toBeUndefined();
    }
  });

  test('parseStrictIsoInstant handles Z and numeric offsets while rejecting invalid dates and offsets', () => {
    expect(parseStrictIsoInstant('2026-10-05T10:11:12.000+07:00')).toBe(
      Date.UTC(2026, 9, 5, 3, 11, 12, 0),
    );
    expect(parseStrictIsoInstant('2026-10-05T10:11:12-0530')).toBe(
      Date.UTC(2026, 9, 5, 15, 41, 12, 0),
    );
    expect(parseStrictIsoInstant('2024-02-29T10:11:12.5Z')).toBe(
      Date.UTC(2024, 1, 29, 10, 11, 12, 500),
    );

    for (const invalid of [
      '2026-02-31T10:11:12Z',
      '2026-02-29T10:11:12+07:00',
      '2026-10-05T24:00:00Z',
      '2026-10-05T10:11:12+24:00',
      '2026-10-05T10:11:12+07:60',
      '2026-10-05T10:11:12',
    ]) {
      expect(parseStrictIsoInstant(invalid)).toBeUndefined();
    }
  });
});
