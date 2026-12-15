import { z } from 'zod';
import { isForbiddenShellExecutable } from './contract.ts';

/** Sibling host defaults policy file for `devkit-dev` beside `apps-profile.json` and `release-memory.json`. */
export const DEV_STAND_HOST_DEFAULTS_FILE = 'dev-stand-defaults.json';

const POSIX_IDENTITY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;

function isInsideRootDirectory(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function validateCanonicalAbsolutePath(
  value: string,
  options: { label: string; rejectRootDir: boolean },
): string | null {
  if (value.length === 0 || value.length > 512) {
    return `${options.label} must be between 1 and 512 characters`;
  }
  if (/[\0\r\n]/.test(value) || value.endsWith('\\')) {
    return `${options.label} must be single-line without NUL bytes or trailing backslash`;
  }
  if (value.includes('\\')) {
    return `${options.label} must use POSIX forward slashes without backslashes`;
  }
  if (/\s/.test(value)) {
    return `${options.label} must not contain whitespace`;
  }
  if (!value.startsWith('/')) {
    return `${options.label} must be an absolute POSIX path`;
  }
  if (value === '/' && options.rejectRootDir) {
    return `${options.label} cannot be "/"`;
  }
  if (value.length > 1 && value.endsWith('/')) {
    return `${options.label} must not have a trailing slash`;
  }
  const segments = value.slice(1).split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      return `${options.label} must be canonical without empty, "." or ".." segments`;
    }
  }
  return null;
}

const PosixIdentityNameSchema = z
  .string()
  .regex(
    POSIX_IDENTITY_PATTERN,
    'must be an explicit POSIX name matching /^[A-Za-z_][A-Za-z0-9_.-]*$/',
  )
  .refine((value) => !value.includes('..'), 'must not contain ".."');

const HostBunPathSchema = z.string().superRefine((value, ctx) => {
  const problem = validateCanonicalAbsolutePath(value, {
    label: 'bunPath',
    rejectRootDir: true,
  });
  if (problem !== null) {
    ctx.addIssue({ code: 'custom', message: problem });
    return;
  }
  if (isForbiddenShellExecutable(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `bunPath "${value}" cannot name a forbidden shell launcher`,
    });
  }
});

const PreferredBinDirSchema = z.string().superRefine((value, ctx) => {
  const problem = validateCanonicalAbsolutePath(value, {
    label: 'preferredBinDirs entry',
    rejectRootDir: true,
  });
  if (problem !== null) {
    ctx.addIssue({ code: 'custom', message: problem });
    return;
  }
  if (isInsideRootDirectory('/root', value)) {
    ctx.addIssue({
      code: 'custom',
      message: `preferredBinDirs entry "${value}" cannot point inside /root`,
    });
  }
});

const DEV_STAND_HOST_DEFAULTS_SHAPE = {
  schema: z.literal('dev-stand-host-defaults/v1'),
  user: PosixIdentityNameSchema.optional(),
  group: PosixIdentityNameSchema.optional(),
  allowRoot: z.boolean().optional(),
  bunPath: HostBunPathSchema.optional(),
  preferredBinDirs: z.array(PreferredBinDirSchema).min(1).max(32).optional(),
};

type DevStandHostDefaultsFields = {
  user?: string | undefined;
  group?: string | undefined;
  allowRoot?: boolean | undefined;
  bunPath?: string | undefined;
  preferredBinDirs?: readonly string[] | undefined;
};

function validateDevStandHostDefaults(
  defaults: DevStandHostDefaultsFields,
  ctx: z.RefinementCtx,
): void {
  if (defaults.user === 'root' && defaults.allowRoot === false) {
    ctx.addIssue({
      code: 'custom',
      path: ['allowRoot'],
      message: 'user "root" contradicts allowRoot: false',
    });
  }
  if (
    defaults.user !== undefined &&
    defaults.user !== 'root' &&
    defaults.allowRoot === true
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['allowRoot'],
      message: `non-root user "${defaults.user}" contradicts allowRoot: true`,
    });
  }
  if (
    defaults.bunPath !== undefined &&
    isInsideRootDirectory('/root', defaults.bunPath) &&
    defaults.user !== 'root' &&
    defaults.allowRoot !== true
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['bunPath'],
      message:
        'bunPath inside /root requires user "root" or allowRoot: true, or a shared executable path such as /usr/local/bin/bun',
    });
  }
  if (defaults.preferredBinDirs !== undefined) {
    const seen = new Set<string>();
    for (const [index, dir] of defaults.preferredBinDirs.entries()) {
      if (seen.has(dir)) {
        ctx.addIssue({
          code: 'custom',
          path: ['preferredBinDirs', index],
          message: `duplicate preferredBinDirs entry "${dir}"`,
        });
      } else {
        seen.add(dir);
      }
    }
  }
}

/**
 * Strict machine-wide defaults schema for `devkit-dev` stored at `/etc/stitchdevkit/dev-stand-defaults.json`.
 * Used by `node-policy check`/`write` so typos and unknown keys are refused when authoring.
 */
export const DevStandHostDefaultsSchema = z
  .strictObject(DEV_STAND_HOST_DEFAULTS_SHAPE)
  .superRefine(validateDevStandHostDefaults);

/**
 * Forward-compatible reader schema for `/etc/stitchdevkit/dev-stand-defaults.json`:
 * accepts and strips unknown additive keys within `dev-stand-host-defaults/v1` so older
 * consumer DevKit installations keep reading host defaults when a newer version adds optional fields.
 */
export const DevStandHostDefaultsReaderSchema = z
  .object(DEV_STAND_HOST_DEFAULTS_SHAPE)
  .superRefine(validateDevStandHostDefaults);

export type DevStandHostDefaults = z.infer<typeof DevStandHostDefaultsSchema>;

/** Summarize a valid `dev-stand-defaults.json` document for `node-policy` diagnostics. */
export function describeDevStandHostDefaults(defaults: DevStandHostDefaults): string {
  const parts: string[] = [];
  if (defaults.user !== undefined) parts.push(`user=${defaults.user}`);
  if (defaults.group !== undefined) parts.push(`group=${defaults.group}`);
  if (defaults.allowRoot !== undefined) parts.push(`allowRoot=${defaults.allowRoot}`);
  if (defaults.bunPath !== undefined) parts.push(`bunPath=${defaults.bunPath}`);
  if (defaults.preferredBinDirs !== undefined) {
    parts.push(`preferredBinDirs=${defaults.preferredBinDirs.join(':')}`);
  }
  return parts.length > 0
    ? `dev stand defaults: ${parts.join(', ')}`
    : 'dev stand defaults: empty';
}
