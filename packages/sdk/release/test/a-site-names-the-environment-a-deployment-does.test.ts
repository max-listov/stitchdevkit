import { expect, test } from 'bun:test';
import { DeclaredSiteEnvironmentSchema } from 'stitchdevkit/quality/passport';
import { ReleaseDeploymentDeclarationSchema } from '../src/contract/observation.ts';

/**
 * One word, read through both schemas that claim to hold the same vocabulary.
 *
 * A site declares the environment it answers in, and the words are a deployment's
 * words. The two live in packages that may not import each other — the node's
 * multicall binary compiles from this engine, which is what made 0.106.0
 * uninstallable — so the form is written twice on purpose. Twice-written forms
 * drift silently: the first `preview-7` refused on one side and accepted on the
 * other would be a consumer joining a site to a deployment that does not exist.
 *
 * This is the gate rather than the care: it fails on the first word the two sides
 * disagree about, in either direction.
 */
function deploymentAccepts(environment: string): boolean {
  return ReleaseDeploymentDeclarationSchema.safeParse({
    deploymentId: 'web',
    environment,
  }).success;
}

function siteAccepts(environment: string): boolean {
  return DeclaredSiteEnvironmentSchema.safeParse(environment).success;
}

test('every word a deployment may be named by is a word a site may answer in', () => {
  for (const environment of [
    'production',
    'development',
    'preview-7',
    'staging-eu-1',
    'x',
  ]) {
    expect(deploymentAccepts(environment)).toBe(true);
    expect(siteAccepts(environment)).toBe(true);
  }
});

test('and what one refuses the other refuses, in the same words', () => {
  for (const environment of ['Production', 'dev site', 'prod_1', 'prod.1', '']) {
    expect(deploymentAccepts(environment)).toBe(false);
    expect(siteAccepts(environment)).toBe(false);
  }
});

/**
 * The bound is the one place the two are allowed to differ, and it is named here
 * so the difference is a decision rather than a discovery: a site's environment is
 * capped at 64 characters because it is written by hand into a declaration, while
 * a deployment name arrives from a node that already bounds it elsewhere.
 */
test('the length bound is declared, not accidental', () => {
  expect(siteAccepts('p'.repeat(64))).toBe(true);
  expect(siteAccepts('p'.repeat(65))).toBe(false);
});
