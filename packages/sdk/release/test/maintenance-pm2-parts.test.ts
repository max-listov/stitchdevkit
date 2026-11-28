import { expect, test } from 'bun:test';
import { MaintenancePm2ConfigSchema } from './fixtures/maintenance-pm2-config.ts';
import { MAINTENANCE_PM2_PARTS } from './fixtures/maintenance-pm2-native-part.ts';

test('the three parts of the native maintenance run hold every case once', () => {
  const all = MAINTENANCE_PM2_PARTS.flat();
  expect([...all].sort()).toEqual(
    [...MaintenancePm2ConfigSchema.shape.fault.options].sort(),
  );
  expect(new Set(all).size).toBe(all.length);
  const lengths = MAINTENANCE_PM2_PARTS.map((part) => part.length);
  expect(Math.max(...lengths) - Math.min(...lengths)).toBeLessThanOrEqual(1);
});
