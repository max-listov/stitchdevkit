import { sha256Hex } from '../../../src/canonical-json.ts';

const IDENTITY_SLUG_PATTERN = /^[a-z0-9-]+$/;

export interface DiscoveredDevStandUnit {
  unit: string;
  validUnit: boolean;
  standId: string;
  declaredProjectId: string | null;
  projectRoot: string;
  roleId: string;
  /** The timer of a scheduled role, whose service runs once per instant; `null` for one that stays up. */
  timer: string | null;
  /** How DevKit manages this unit (`'declared'` for DEV stands, `'ad-hoc'` for single-command processes). */
  management: 'declared' | 'ad-hoc';
  /** Deployment environment (`'development'` for DEV stands, `'local'` by default for ad-hoc processes). */
  environment?: string;
}

export function slugifyIdentityPart(raw: string, fallbackPrefix: string): string {
  if (IDENTITY_SLUG_PATTERN.test(raw)) return raw;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  const suffix = sha256Hex(raw).slice(0, 8);
  return cleaned.length > 0 ? `${cleaned}-${suffix}` : `${fallbackPrefix}-${suffix}`;
}

/** Deterministic, collision-safe `targetId` / role slug derived from an ad-hoc process name. */
export function adHocRoleId(name: string): string {
  return slugifyIdentityPart(name, 'process');
}
