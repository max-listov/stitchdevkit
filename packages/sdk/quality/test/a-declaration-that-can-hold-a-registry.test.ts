import { describe, expect, test } from 'bun:test';
import {
  DeclaredDomainSchema,
  DeclaredOrderSourceSchema,
} from '../src/passport-declared-schema.ts';
import {
  conflictingProductSources,
  declaredRepositoryRole,
} from '../src/passport-members.ts';
import { type Passport, PassportSchema } from '../src/passport-schema.ts';

function declaration(identity: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 1,
    identity: { repositoryId: 'example/example', ...identity },
  };
}

function parsed(identity: Record<string, unknown>): Passport {
  const result = PassportSchema.safeParse(declaration(identity));
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

describe('a declaration that can hold what a registry held', () => {
  test('the order source names the file the orders live in', () => {
    expect(
      DeclaredOrderSourceSchema.parse({
        channel: 'telegram',
        registry: 'data/orders.json',
      }),
    ).toEqual({ channel: 'telegram', registry: 'data/orders.json' });
    /* Repository-relative, because an absolute path is a claim about a machine. */
    expect(
      DeclaredOrderSourceSchema.safeParse({
        channel: 'telegram',
        registry: '/srv/orders.json',
      }).success,
    ).toBe(false);
    /* And the field stays optional: a channel with no file is a real state. */
    expect(
      DeclaredOrderSourceSchema.parse({ channel: 'telegram' }).registry,
    ).toBeUndefined();
  });

  test('a stand and a companion are roles a declaration can state', () => {
    expect(parsed({ role: 'acceptance-stand' }).identity.role).toBe('acceptance-stand');
    expect(parsed({ role: 'product-companion' }).identity.role).toBe('product-companion');
    expect(PassportSchema.safeParse(declaration({ role: 'mirror' })).success).toBe(false);
  });

  test('a role is inferred only where the shape can say it', () => {
    expect(declaredRepositoryRole(parsed({}))).toBe('source');
    expect(declaredRepositoryRole(parsed({ role: 'acceptance-stand' }))).toBe(
      'acceptance-stand',
    );
    const paired = PassportSchema.parse({
      ...declaration({}),
      source: {
        repositoryId: 'example/example-source',
        policy: 'public-source',
        documentationRoot: 'docs',
      },
    });
    expect(declaredRepositoryRole(paired)).toBe('private-workspace');
  });

  test('a product key is refused when it is written as a repository key', () => {
    /*
     * The two look alike and the difference is the slash. Written with one, the
     * value parsed everywhere here and was refused two steps away by whatever
     * reports a release under its product — five red tests that named neither the
     * field nor the file. Refused on the field, it is one finding.
     */
    expect(
      PassportSchema.safeParse(declaration({ project: 'owner/product' })).success,
    ).toBe(false);
    expect(parsed({ project: 'product' }).identity.project).toBe('product');
  });

  test('a successor is named by the repository being left, and never itself', () => {
    expect(parsed({ supersededBy: 'example/example-next' }).identity.supersededBy).toBe(
      'example/example-next',
    );
    expect(
      PassportSchema.safeParse(declaration({ supersededBy: 'example/example' })).success,
    ).toBe(false);
  });

  test('a display name is written only when it differs from the key', () => {
    expect(
      parsed({ project: 'stitchdevkit', productName: 'StitchDevKit' }).identity
        .productName,
    ).toBe('StitchDevKit');
    /* Restating the key is the same tautology as `owner: <this repo>`. */
    expect(
      PassportSchema.safeParse(
        declaration({ project: 'stitchdevkit', productName: 'stitchdevkit' }),
      ).success,
    ).toBe(false);
    /* And a name for a product this repository does not claim is not a name. */
    expect(
      PassportSchema.safeParse(declaration({ productName: 'StitchDevKit' })).success,
    ).toBe(false);
  });
});

describe('the sites a product serves', () => {
  test('a hostname is accepted, and a declaration without sites stays valid', () => {
    expect(
      DeclaredDomainSchema.parse({
        sites: [
          { domain: 'example.com', environment: 'production' },
          { domain: 'shop.example.com', environment: 'production' },
        ],
      }).sites,
    ).toEqual([
      { domain: 'example.com', environment: 'production' },
      { domain: 'shop.example.com', environment: 'production' },
    ]);
    /* The field is optional: a product with no site of its own is a real state. */
    expect(DeclaredDomainSchema.parse({}).sites).toBeUndefined();
    expect(
      PassportSchema.safeParse({
        schemaVersion: 1,
        identity: { repositoryId: 'example/example' },
        domain: { sites: [{ domain: 'example.com', environment: 'production' }] },
      }).success,
    ).toBe(true);
  });

  test('anything that is not a hostname is refused, with the path to the field', () => {
    for (const domain of [
      'https://example.com',
      'example.com/path',
      'example.com:443',
      'Example.com',
      'example',
      '-example.com',
      '',
    ]) {
      const result = DeclaredDomainSchema.safeParse({ sites: [{ domain }] });
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues[0]?.path).toEqual(['sites', 0, 'domain']);
    }
  });

  test('a repeated host is refused rather than collapsed', () => {
    /*
     * Two entries for one host is not a preference between them, and a reader that
     * de-duplicates silently hides the edit that produced them.
     */
    const result = DeclaredDomainSchema.safeParse({
      sites: [
        { domain: 'example.com', environment: 'production' },
        { domain: 'example.com', environment: 'production' },
      ],
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(['sites', 1, 'domain']);
    expect(result.error.issues[0]?.message).toContain('repeats example.com');
  });

  test('a product declares its production and its development host, and both are read', () => {
    /*
     * The case the field was made for: before it, `dev.example.app` could only
     * be declared beside `example.app` with nothing to tell them apart, so it
     * was not declared at all.
     */
    const declared = DeclaredDomainSchema.parse({
      sites: [
        { domain: 'example.app', environment: 'production' },
        { domain: 'dev.example.app', environment: 'development' },
      ],
    });
    expect(declared.sites).toEqual([
      { domain: 'example.app', environment: 'production' },
      { domain: 'dev.example.app', environment: 'development' },
    ]);
    /* A preview environment is a word nobody can enumerate in advance. */
    expect(
      DeclaredDomainSchema.parse({
        sites: [{ domain: 'preview-7.example.com', environment: 'preview-7' }],
      }).sites?.[0]?.environment,
    ).toBe('preview-7');
  });

  test('a site without an environment is refused, and is never read as production', () => {
    /* Defaulting it would be the hand-kept dictionary this list replaces, wrong first for development hosts. */
    expect(
      DeclaredDomainSchema.safeParse({ sites: [{ domain: 'example.com' }] }).success,
    ).toBe(false);
  });

  test('an environment outside the deployment vocabulary is refused by the field', () => {
    for (const environment of ['Production', 'dev site', 'prod_1', '']) {
      const result = DeclaredDomainSchema.safeParse({
        sites: [{ domain: 'example.com', environment }],
      });
      expect(result.success).toBe(false);
      if (result.success) continue;
      expect(result.error.issues[0]?.path).toEqual(['sites', 0, 'environment']);
    }
  });

  test('one host in two environments is still a repeat', () => {
    /* One name answers in one environment; two rows for it leave a consumer
     * joining a log with nothing to choose by. */
    const result = DeclaredDomainSchema.safeParse({
      sites: [
        { domain: 'example.com', environment: 'production' },
        { domain: 'example.com', environment: 'development' },
      ],
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual(['sites', 1, 'domain']);
  });

  test('a client site is told by domain.client, not by a flag on the site', () => {
    /* A per-site flag would be a second place for one fact, and the two would
     * disagree the first time either was edited. */
    expect(
      DeclaredDomainSchema.safeParse({
        sites: [{ domain: 'example.com', client: true }],
      }).success,
    ).toBe(false);
    const declared = DeclaredDomainSchema.parse({
      client: { key: 'acme' },
      sites: [{ domain: 'example.com', environment: 'production' }],
    });
    expect(declared.client?.key).toBe('acme');
  });
});

describe('whether two repositories claim one product', () => {
  const source = (repositoryId: string, project: string, role?: string) =>
    PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId, project, ...(role === undefined ? {} : { role }) },
    });

  test('two sources of one product is a finding, and one is not', () => {
    expect(
      conflictingProductSources([
        source('example/one', 'stitchdevkit'),
        source('example/two', 'stitchdevkit'),
      ]),
    ).toEqual([
      'product stitchdevkit is sourced by example/one, example/two; one product has one source, and a stand or a companion says so with identity.role',
    ]);
    expect(conflictingProductSources([source('example/one', 'stitchdevkit')])).toEqual(
      [],
    );
  });

  test('a stand and a companion name the product without claiming to source it', () => {
    /*
     * The whole reason the two roles exist: before them these declarations were
     * inferred as sources, and a consumer aggregating products was told a product
     * had three.
     */
    expect(
      conflictingProductSources([
        source('example/one', 'stitchdevkit'),
        source('example/stand', 'stitchdevkit', 'acceptance-stand'),
        source('example/bot', 'stitchdevkit', 'product-companion'),
      ]),
    ).toEqual([]);
  });

  test('a repository declaring no product is not counted against any', () => {
    expect(
      conflictingProductSources([
        PassportSchema.parse({
          schemaVersion: 1,
          identity: { repositoryId: 'example/loner' },
        }),
        source('example/one', 'stitchdevkit'),
      ]),
    ).toEqual([]);
  });
});
