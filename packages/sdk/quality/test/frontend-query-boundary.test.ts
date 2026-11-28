import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type FrontendQueryBoundary,
  inspectFrontendQueryBoundary,
} from '../src/frontend-query-boundary.ts';

const tempRoot = temporaryRoots();

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-query-boundary-');
  for (const [path, source] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, source);
  }
  return root;
}

const DECLARATION: FrontendQueryBoundary = {
  version: 1,
  presentation: ['src/components/**/*.tsx'],
  owners: ['src/queries/**/*.ts'],
  providers: [
    { path: 'src/app/query-provider.tsx', reason: 'the application composition root' },
  ],
  rawOwners: [
    { path: 'src/queries/composite.ts', reason: 'dynamic useQueries composition' },
  ],
  queryPackages: [
    {
      module: '@tanstack/react-query',
      kind: 'raw',
      providerExports: ['QueryClient', 'QueryClientProvider'],
    },
    { module: 'react-query-kit', kind: 'owner' },
  ],
  apiClients: ['@app/api'],
};

test('presentation cannot own a query, API read or inline key', async () => {
  const root = await fixture({
    'src/components/card.tsx': `
      import { useQuery } from '@tanstack/react-query';
      import { api } from '@app/api';
      export function Card() {
        return useQuery({ queryKey: ['card'], queryFn: () => api.card.read() }).data;
      }
    `,
    'src/queries/composite.ts': `import { useQueries } from '@tanstack/react-query';
      export const useComposite = () => useQueries({ queries: [] });`,
    'src/app/query-provider.tsx': `import { QueryClientProvider } from '@tanstack/react-query';
      export const Provider = QueryClientProvider;`,
  });
  const findings = await inspectFrontendQueryBoundary({ root, declaration: DECLARATION });
  expect(findings.map((finding) => finding.kind)).toEqual([
    'presentation-query-import',
    'presentation-api-client',
    'presentation-inline-key',
  ]);
});

test('domain hooks own typed reads and components may call those hooks', async () => {
  const root = await fixture({
    'src/components/card.tsx': `import { useCard } from '../queries/card';
      export function Card() { return useCard().data; }`,
    'src/queries/card.ts': `import { createQuery } from 'react-query-kit';
      import { api } from '@app/api';
      type Card = Awaited<ReturnType<typeof api.card.read>>;
      export const useCard = createQuery<Card>({ queryKey: ['card'], fetcher: api.card.read });`,
    'src/queries/composite.ts': `import { useQueries } from '@tanstack/react-query';
      export const useComposite = () => useQueries({ queries: [] });`,
    'src/app/query-provider.tsx': `import { QueryClientProvider } from '@tanstack/react-query';
      export const Provider = QueryClientProvider;`,
  });
  expect(await inspectFrontendQueryBoundary({ root, declaration: DECLARATION })).toEqual(
    [],
  );
});

test('raw and provider exceptions are exact and stale checked', async () => {
  const root = await fixture({
    'src/queries/card.ts': `import { createQuery } from 'react-query-kit';
      export const useCard = createQuery({ queryKey: ['card'], fetcher: async () => null });`,
    'src/queries/composite.ts': 'export const useComposite = () => [];',
    'src/app/query-provider.tsx': 'export const Provider = ({ children }) => children;',
    'src/components/raw.tsx': `import { QueryClientProvider } from '@tanstack/react-query';
      export const Raw = QueryClientProvider;`,
  });
  const findings = await inspectFrontendQueryBoundary({ root, declaration: DECLARATION });
  expect(findings.map((finding) => finding.kind)).toEqual([
    'stale-provider',
    'presentation-query-import',
    'provider-outside-root',
    'stale-raw-owner',
  ]);
});

test('a provider import does not exempt query hooks imported beside it', async () => {
  const root = await fixture({
    'src/queries/composite.ts': `import { useQueries } from '@tanstack/react-query';
      export const useComposite = () => useQueries({ queries: [] });`,
    'src/app/query-provider.tsx': `import {
      QueryClientProvider,
      useQuery,
    } from '@tanstack/react-query';
      export const Provider = QueryClientProvider;
      export const query = useQuery;`,
  });
  expect(
    await inspectFrontendQueryBoundary({ root, declaration: DECLARATION }),
  ).toContainEqual({
    kind: 'query-outside-owner',
    file: 'src/app/query-provider.tsx',
    line: 1,
    detail: '@tanstack/react-query belongs in an owner matching src/queries/**/*.ts',
  });
});
