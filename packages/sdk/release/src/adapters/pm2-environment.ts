import { z } from 'zod';

const Pm2EnvironmentSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]).transform(String),
);

/** PM2 keeps ecosystem scalars; the child process receives their string values. */
export function readPm2Environment(value: unknown): Record<string, string> {
  return Pm2EnvironmentSchema.parse(value);
}
