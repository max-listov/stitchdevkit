import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parsePassportForCatalog } from '../src/passport.ts';

const declaration = (site: Record<string, unknown>) =>
  JSON.stringify({
    schemaVersion: 1,
    identity: { repositoryId: 'owner/landing' },
    domain: {
      sites: [{ domain: 'landing.invalid', environment: 'production', ...site }],
      placement: { ports: { notApplicable: 'the site is files the node serves' } },
    },
  });

test('a catalog reads a site placed on a role of files with no port', () => {
  const passport = parsePassportForCatalog({
    text: declaration({ target: 'site' }),
    root: '/repositories/landing',
  });
  expect(passport.domain?.sites).toMatchObject([
    { domain: 'landing.invalid', target: 'site' },
  ]);
});

test('a refusal names the version of the DevKit that read the declaration', () => {
  const version = JSON.parse(
    readFileSync(path.join(import.meta.dir, '../../package.json'), 'utf8'),
  ).version;
  expect(() =>
    parsePassportForCatalog({
      text: declaration({ target: 'site', port: 0 }),
      root: '/repositories/landing',
    }),
  ).toThrow(`(read by stitchdevkit ${version};`);
});
