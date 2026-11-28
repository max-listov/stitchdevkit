import { expect, test } from 'bun:test';
import { PassportRepositoryIdentitySchema } from '../../src/passport-repository-identity.ts';

test('Quality uses the owning portable identity without changing its projection or refusals', () => {
  expect(
    PassportRepositoryIdentitySchema.parse({
      repositoryId: 'owner/checkout',
      project: 'product',
      productName: 'Product',
      supersededBy: 'owner/replacement',
      deployment: 'unrelated projection field',
    }),
  ).toEqual({
    repositoryId: 'owner/checkout',
    project: 'product',
    productName: 'Product',
    supersededBy: 'owner/replacement',
  });
  for (const [input, field] of [
    [{ repositoryId: 'owner/checkout', project: 'owner/product' }, 'project'],
    [{ repositoryId: 'checkout', project: 'checkout' }, 'project'],
    [
      { repositoryId: 'owner/checkout', project: 'product', productName: 'product' },
      'productName',
    ],
    [{ repositoryId: 'owner/checkout', productName: 'Product' }, 'productName'],
    [{ repositoryId: 'owner/checkout', supersededBy: 'owner/checkout' }, 'supersededBy'],
  ] satisfies Array<[Record<string, string>, string]>) {
    const result = PassportRepositoryIdentitySchema.safeParse(input);
    expect(result.success).toBe(false);
    if (result.success) throw new Error('Invalid passport identity passed');
    expect(result.error.issues.some((issue) => issue.path[0] === field)).toBe(true);
  }
});
