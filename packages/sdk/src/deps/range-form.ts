/**
 * The shape of a dependency range `devkit-deps` rewrites, so that the rewrite keeps it: `^1.2.3`
 * stays a caret range, `~1.2` a tilde range of two parts, `1.x` an x-range, `1` a major-only
 * range and `1.2.3` an exact pin. A compound range (`>=1 <2`), a tag (`latest`) and a bare
 * wildcard (`*`) have no such shape, and are left as written.
 */

export type RangeOperator = '^' | '~' | '=' | '';

export interface RangeForm {
  readonly operator: RangeOperator;
  /** One to three parts, each a number or the wildcard token written there (`x`, `X`, `*`). */
  readonly parts: readonly string[];
  /** The prerelease of a full three-number version, without its `-`. */
  readonly prerelease: string | null;
}

const WILDCARD = /^[xX*]$/u;
const NUMBER = /^(?:0|[1-9]\d*)$/u;
const PRERELEASE = /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/u;

/** Read the form of `spec`, or `null` when it has none `devkit-deps` keeps. */
export function parseRangeForm(spec: string): RangeForm | null {
  const trimmed = spec.trim();
  const first = trimmed.charAt(0);
  const operator: RangeOperator =
    first === '^' || first === '~' || first === '=' ? first : '';
  const rest = trimmed.slice(operator.length);
  const dash = rest.indexOf('-');
  const core = dash === -1 ? rest : rest.slice(0, dash);
  const prerelease = dash === -1 ? null : rest.slice(dash + 1);
  const parts = core.split('.');
  if (parts.length === 0 || parts.length > 3) return null;
  let wildcardSeen = false;
  for (const part of parts) {
    if (WILDCARD.test(part)) {
      wildcardSeen = true;
      continue;
    }
    if (!NUMBER.test(part) || wildcardSeen) return null;
  }
  if (WILDCARD.test(parts[0] ?? '')) return null;
  if (prerelease !== null) {
    if (parts.length !== 3 || wildcardSeen || !PRERELEASE.test(prerelease)) return null;
  }
  return { operator, parts, prerelease };
}

/** The lowest version `form` admits: its numbers, zero for a wildcard or a missing part. */
export function rangeFloor(form: RangeForm): string {
  const numbers = [0, 1, 2].map((index) => {
    const part = form.parts[index];
    return part === undefined || WILDCARD.test(part) ? '0' : part;
  });
  return `${numbers.join('.')}${form.prerelease === null ? '' : `-${form.prerelease}`}`;
}

/**
 * `form` rewritten around `target`: each number takes the target's number in its place and each
 * wildcard stays. `null` when the form cannot name the target (a prerelease target needs all three
 * numbers).
 */
export function rewriteRange(form: RangeForm, target: string): string | null {
  const dash = target.indexOf('-');
  const core = (dash === -1 ? target : target.slice(0, dash)).split('.');
  const prerelease = dash === -1 ? null : target.slice(dash + 1);
  const numeric = form.parts.filter((part) => !WILDCARD.test(part)).length;
  if (prerelease !== null && numeric !== 3) return null;
  const parts = form.parts.map((part, index) =>
    WILDCARD.test(part) ? part : (core[index] ?? '0'),
  );
  return `${form.operator}${parts.join('.')}${prerelease === null ? '' : `-${prerelease}`}`;
}

/** A dependency that names an npm registry version: its own name or the package an alias names. */
export interface RegistrySpec {
  /** The package the registry is asked about. */
  readonly registryName: string;
  /** The range part of the spec. */
  readonly range: string;
  /** The spec with `range` replaced, in the same shape (`npm:<name>@<range>` for an alias). */
  readonly render: (range: string) => string;
}

/** Read `spec` of `name` as a registry dependency; an `npm:` alias names another package. */
export function parseRegistrySpec(name: string, spec: string): RegistrySpec {
  const trimmed = spec.trim();
  if (!trimmed.startsWith('npm:'))
    return { registryName: name, range: trimmed, render: (range) => range };
  const aliased = trimmed.slice('npm:'.length);
  const at = aliased.indexOf('@', aliased.startsWith('@') ? 1 : 0);
  const registryName = at === -1 ? aliased : aliased.slice(0, at);
  const range = at === -1 ? '' : aliased.slice(at + 1);
  return { registryName, range, render: (next) => `npm:${registryName}@${next}` };
}
