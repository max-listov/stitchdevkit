import { describe, expect, test } from 'bun:test';
import { DeclaredNodeRouteSchema } from '../src/contract/declared-node-route.ts';
import {
  createNodeReadOnlyClient,
  nodeReadRequest,
} from '../src/node/read/read-only-client.ts';
import { NodeRoutesReadResultSchema } from '../src/node/route/routes-read.ts';
import {
  CompatibleDeclaredNodeRouteSchema,
  CompatibleNodeRoutesReadResultSchema,
} from '../src/read-only/read-only-routes-contract.ts';

const route = {
  identity: {
    schemaVersion: 1,
    projectId: 'fixture',
    deploymentId: 'main',
    environment: 'production',
  },
  routeId: 'web',
  targetId: 'web',
  domains: ['fixture.example.invalid'],
  upstream: 'http://127.0.0.1:3065',
  pathPrefix: '/api/',
  writer: 'project',
  installed: false,
};
const result = {
  schema: 'node-routes-read/v1',
  router: { owns: false, includeRoot: null },
  registry: { schema: 'node-routes/v1', revision: 0, routes: [] },
  declared: [route],
  notApplicable: [],
};

describe('route prefixes cross the public read boundary', () => {
  test('producer requires the prefix; an older response remains unknown in the SDK', () => {
    const { pathPrefix: _path, ...older } = route;
    const parsed = NodeRoutesReadResultSchema.safeParse({ ...result, declared: [older] });
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error('missing path accepted by producer');
    expect(parsed.error.issues[0]?.path).toEqual(['declared', 0, 'pathPrefix']);
    const decoded = CompatibleNodeRoutesReadResultSchema.parse({
      ...result,
      declared: [older],
    });
    expect(decoded.declared?.[0]?.pathPrefix).toBeUndefined();
    expect(Object.hasOwn(decoded.declared?.[0] ?? {}, 'pathPrefix')).toBe(false);
    expect(decoded.declared?.[0]?.routeId).toBe('web');
    expect(CompatibleDeclaredNodeRouteSchema.parse(route).pathPrefix).toBe('/api/');
  });

  test('preserves older writer absence and future fields without assigning meaning', () => {
    const { writer: _writer, pathPrefix: _path, ...older } = route;
    const decoded = CompatibleDeclaredNodeRouteSchema.parse(older);
    expect(decoded.writer).toBeUndefined();
    expect(decoded.pathPrefix).toBeUndefined();
    expect(
      CompatibleDeclaredNodeRouteSchema.parse({ ...route, writer: 'future', extra: 42 }),
    ).toMatchObject({ writer: 'future', extra: 42, pathPrefix: '/api/' });
    expect(
      CompatibleNodeRoutesReadResultSchema.parse({ schema: result.schema }).declared,
    ).toBeUndefined();
    expect(
      CompatibleNodeRoutesReadResultSchema.parse({ ...result, declared: [] }).declared,
    ).toEqual([]);
  });

  test('refuses malformed paths at their field, without silently returning the root path', async () => {
    const request = nodeReadRequest({ operation: 'node-routes-read' });
    for (const pathPrefix of ['api/', '', '/api//', '/api?x=1', 42, null]) {
      expect(
        CompatibleDeclaredNodeRouteSchema.safeParse({ ...route, pathPrefix }).success,
      ).toBe(false);
      const client = createNodeReadOnlyClient({
        delivery: async () => ({
          schema: 'resident-node-read-response/v1',
          requestId: request.requestId,
          status: 'ok',
          operation: request.operation,
          result: { ...result, declared: [{ ...route, pathPrefix }] },
        }),
      });
      expect(await client.call(request)).toMatchObject({
        status: 'malformed',
        failure: {
          category: 'contract',
          path: 'result.declared.0.pathPrefix',
        },
      });
    }
  });

  test('unknown route schema refuses and a historical strict declaration refuses the new field', async () => {
    const request = nodeReadRequest({ operation: 'node-routes-read' });
    const client = createNodeReadOnlyClient({
      delivery: async () => ({
        schema: 'resident-node-read-response/v1',
        requestId: request.requestId,
        status: 'ok',
        operation: request.operation,
        result: { ...result, schema: 'node-routes-read/v2' },
      }),
    });
    expect(await client.call(request)).toMatchObject({
      status: 'malformed',
      failure: {
        category: 'contract',
        path: 'result.schema',
      },
    });
    const older = DeclaredNodeRouteSchema.omit({ pathPrefix: true }).safeParse(route);
    expect(older.success).toBe(false);
    if (older.success) throw new Error('historical strict schema accepted new field');
    expect(older.error.issues[0]).toMatchObject({
      code: 'unrecognized_keys',
      keys: ['pathPrefix'],
    });
  });
});
