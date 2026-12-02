import { expect, test } from 'bun:test';
import { MaintenancePm2ConfigSchema } from './fixtures/maintenance-pm2-config.ts';
import {
  MAINTENANCE_PM2_PART_COUNT,
  MAINTENANCE_PM2_PARTS,
} from './fixtures/maintenance-pm2-native-part.ts';

test('the parts of the native maintenance run hold every case once, the two long ones apart', () => {
  const all = MAINTENANCE_PM2_PARTS.flat();
  expect([...all].sort()).toEqual(
    [...MaintenancePm2ConfigSchema.shape.fault.options].sort(),
  );
  expect(new Set(all).size).toBe(all.length);
  const lengths = MAINTENANCE_PM2_PARTS.map((part) => part.length);
  expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1);
  expect(MAINTENANCE_PM2_PARTS).toHaveLength(MAINTENANCE_PM2_PART_COUNT);
  const partOf = (fault: string) =>
    MAINTENANCE_PM2_PARTS.findIndex((part) => part.some((entry) => entry === fault));
  expect(partOf('lifecycle')).not.toBe(partOf('browser'));
});
