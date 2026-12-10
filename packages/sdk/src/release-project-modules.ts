import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, presenceOf, readTextOrNull } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';

/**
 * The release runner's canonical path: the runner file a project keeps, and the path the runner
 * `devkit-release` generates from the declaration takes, so the artifact root and the release
 * control plane are the same for both.
 */
export const RELEASE_RUNNER_PATH = 'scripts/release/runner.ts';

/** The module a consumer's release project is declared in, when it is the first form. */
export const PROJECT_CONFIG_MODULE = 'scripts/release/project-config.ts';

/** The short declaration at the repository root: `export default defineApp({ ... })`. */
export const APP_DECLARATION_MODULE = 'devkit.config.ts';

/**
 * Where a consumer the engine releases keeps its release project, in the order they are looked
 * for: the module that exports `releaseProject`, and the declaration of a managed application,
 * whose project is `managedApplicationRelease.project`, of a site of files, whose project is
 * `staticSiteRelease.project` (or `releaseDeployConfig.project` when the declaration exports a
 * whole deploy configuration). Both `scripts/release/` and `scripts/releases/` are checked; a
 * project with another entrypoint may declare `stitchdevkit.releaseModule` in its root `package.json`.
 */
export const RELEASE_PROJECT_MODULES: readonly string[] = [
  APP_DECLARATION_MODULE,
  PROJECT_CONFIG_MODULE,
  'scripts/release/declaration.ts',
  'scripts/releases/project-config.ts',
  'scripts/releases/declaration.ts',
];

/** Structured resolution outcome for a project's release declaration module. */
export type ReleaseProjectModuleResolution =
  | {
      readonly status: 'found';
      readonly module: string;
      readonly source: 'configured' | 'convention';
    }
  | { readonly status: 'absent' }
  | { readonly status: 'invalid'; readonly configured: string; readonly reason: string };

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

async function readConfiguredReleaseModule(
  root: string,
): Promise<{ declared: false } | { declared: true; value: unknown }> {
  const raw = await readTextOrNull(path.join(root, 'package.json'));
  if (raw === null) return { declared: false };
  const parsed = parseJsonOrNull(raw);
  if (typeof parsed !== 'object' || parsed === null) return { declared: false };
  const stitchdevkit = Reflect.get(parsed, 'stitchdevkit');
  if (typeof stitchdevkit !== 'object' || stitchdevkit === null)
    return { declared: false };
  if (!Object.hasOwn(stitchdevkit, 'releaseModule')) return { declared: false };
  const value = Reflect.get(stitchdevkit, 'releaseModule');
  if (value === undefined) return { declared: false };
  return { declared: true, value };
}

/**
 * Resolve the release project module a consumer holds: first an explicit
 * `stitchdevkit.releaseModule` in root `package.json` (validated fail-closed with no fallback to
 * convention paths when invalid or missing), then the conventional `scripts/release/` and
 * `scripts/releases/` paths.
 */
export async function resolveReleaseProjectModule(
  root: string,
): Promise<ReleaseProjectModuleResolution> {
  const resolvedRoot = path.resolve(root);
  const configured = await readConfiguredReleaseModule(resolvedRoot);
  if (configured.declared) {
    if (typeof configured.value !== 'string') {
      return {
        status: 'invalid',
        configured: String(configured.value),
        reason: 'must be a non-empty relative path string',
      };
    }
    const raw = configured.value;
    if (raw.trim() === '' || hasControlCharacter(raw)) {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'must be a non-empty relative path without control characters',
      };
    }
    if (
      path.isAbsolute(raw) ||
      path.win32.isAbsolute(raw) ||
      raw.includes('\\') ||
      raw.startsWith('/') ||
      raw.endsWith('/')
    ) {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'must be a relative POSIX path inside the repository root',
      };
    }
    const segments = raw.split('/');
    if (
      segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'must not contain empty, "." or ".." path segments',
      };
    }
    const candidate = path.resolve(resolvedRoot, raw);
    const info = await presenceOf(() => stat(candidate));
    if (info.status === 'absent') {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'declared file does not exist',
      };
    }
    if (info.status === 'unavailable') {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'declared file cannot be read',
      };
    }
    if (!info.value.isFile()) {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'declared path is not a regular file',
      };
    }
    let realRoot: string;
    let realCandidate: string;
    try {
      realRoot = await realpath(resolvedRoot);
      realCandidate = await realpath(candidate);
    } catch (error) {
      return {
        status: 'invalid',
        configured: raw,
        reason: isMissing(error)
          ? 'declared file does not exist'
          : 'declared file cannot be resolved',
      };
    }
    if (!realCandidate.startsWith(`${realRoot}${path.sep}`)) {
      return {
        status: 'invalid',
        configured: raw,
        reason: 'declared file resolves outside the repository root',
      };
    }
    return { status: 'found', module: raw, source: 'configured' };
  }

  for (const module of RELEASE_PROJECT_MODULES) {
    const info = await presenceOf(() => stat(path.join(resolvedRoot, module)));
    if (info.status === 'unavailable') {
      return { status: 'found', module, source: 'convention' };
    }
    if (info.status === 'ok' && info.value.isFile()) {
      return { status: 'found', module, source: 'convention' };
    }
  }
  return { status: 'absent' };
}
