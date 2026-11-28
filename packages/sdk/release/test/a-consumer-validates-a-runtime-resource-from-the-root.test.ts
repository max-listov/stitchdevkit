import { expect, test } from 'bun:test';
import { type RuntimeResource, RuntimeResourceSchema } from 'stitchdevkit/release';

/** The root is the contract a consumer reads `runtime-resource/v1` through. */
test('the runtime resource schema is exported from the package root', () => {
  expect(RuntimeResourceSchema.shape.schema.value).toBe('runtime-resource/v1');
  const parse: (value: unknown) => RuntimeResource = (value) =>
    RuntimeResourceSchema.parse(value);
  expect(() => parse({})).toThrow();
});
