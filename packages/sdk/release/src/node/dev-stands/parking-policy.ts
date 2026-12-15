import path from 'node:path';
import { z } from 'zod';
import { formatDevStandZodIssues } from '../../dev-stand/contract.ts';
import { readBoundedRegularFileNoFollow } from '../../dev-stand/ownership.ts';
import { DevStandError } from './errors.ts';

/** Sibling node-level parking policy file beside `apps-profile.json` and `dev-stand-defaults.json`. */
export const DEV_STAND_PARKING_FILE = 'dev-stand-parking.json';

const DevStandAutoParkPolicySchema = z.strictObject({
  enabled: z.boolean().default(false),
  defaultIdleAfterSeconds: z
    .number()
    .int()
    .min(1)
    .max(30 * 86_400)
    .default(3_600),
});

const DevStandPermanentServicesPolicySchema = z.strictObject({
  projects: z.array(z.string().min(1).max(128)).max(128).default([]),
  units: z.array(z.string().min(1).max(256)).max(128).default([]),
});

/** Node-level parking defaults stored at `/etc/stitchdevkit/dev-stand-parking.json`. */
export const DevStandParkingPolicySchema = z.strictObject({
  schema: z.literal('dev-stand-parking/v1'),
  autoPark: DevStandAutoParkPolicySchema.optional(),
  permanentServices: DevStandPermanentServicesPolicySchema.optional(),
});

type DevStandParkingPolicy = z.infer<typeof DevStandParkingPolicySchema>;

/** Summarize a valid `dev-stand-parking.json` document for `node-policy` diagnostics. */
export function describeDevStandParkingPolicy(policy: DevStandParkingPolicy): string {
  const parts: string[] = [];
  if (policy.autoPark !== undefined) {
    parts.push(
      `autoPark=${policy.autoPark.enabled ? 'enabled' : 'disabled'}(idle=${policy.autoPark.defaultIdleAfterSeconds}s)`,
    );
  }
  if (policy.permanentServices !== undefined) {
    parts.push(
      `permanentServices=projects:${policy.permanentServices.projects.length}/units:${policy.permanentServices.units.length}`,
    );
  }
  return parts.length > 0
    ? `dev stand parking: ${parts.join(', ')}`
    : 'dev stand parking: empty';
}

/**
 * Read `/etc/stitchdevkit/dev-stand-parking.json` (under `policyDir`) fail-closed with
 * `O_RDONLY | O_NOFOLLOW` and strict UTF-8 decoding. Absent file returns `null`; symlinks,
 * non-regular files, invalid JSON, or schema violations throw `policy-unreadable`.
 */
export async function readDevStandParkingPolicy(
  policyDir: string,
): Promise<DevStandParkingPolicy | null> {
  const filePath = path.join(policyDir, DEV_STAND_PARKING_FILE);
  const read = await readBoundedRegularFileNoFollow(filePath);
  if (read.status === 'absent') return null;
  if (read.status === 'refused') {
    throw new DevStandError(
      'policy-unreadable',
      `${filePath} cannot be read safely: ${read.detail}`,
    );
  }
  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(read.bytes);
  } catch (error) {
    throw new DevStandError('policy-unreadable', `${filePath} is not valid UTF-8`, {
      cause: error,
    });
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new DevStandError(
      'policy-unreadable',
      `${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const parsed = DevStandParkingPolicySchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new DevStandError(
      'policy-unreadable',
      `${filePath} is not a valid dev-stand-parking/v1 document: ${formatDevStandZodIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}
