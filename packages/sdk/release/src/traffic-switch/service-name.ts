import { sha256Hex } from '../../../src/canonical-json.ts';

/**
 * The switch's name of a route of a deployment: the deployment and the route, unique on the node,
 * in the characters the control contract accepts. A name longer than the contract's 63 characters
 * keeps its start and ends in a digest of the whole, so two long names still differ.
 */
export function switchServiceName(parts: readonly string[]): string {
  const whole = parts
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '');
  return whole.length <= 63
    ? whole
    : `${whole.slice(0, 50)}-${sha256Hex(whole).slice(0, 12)}`;
}
