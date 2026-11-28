import { matchesGlob, relative, resolve } from 'node:path';
import type { z } from 'zod';
import {
  inspectFrontendQuerySource,
  type SourceImport,
} from './frontend-query-source.ts';
import type { FrontendQueryBoundarySchema } from './passport-rules-schema.ts';
import { collectSourceFiles } from './semantic-policy.ts';

export type FrontendQueryBoundary = z.infer<typeof FrontendQueryBoundarySchema>;

interface FrontendQueryFinding {
  kind:
    | 'presentation-query-import'
    | 'presentation-api-client'
    | 'presentation-inline-key'
    | 'query-outside-owner'
    | 'api-client-outside-owner'
    | 'raw-owner-not-allowed'
    | 'provider-outside-root'
    | 'stale-raw-owner'
    | 'stale-provider'
    | 'overlapping-boundary';
  file: string;
  line: number;
  detail: string;
}

function normalPath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//u, '');
}

function matches(path: string, globs: readonly string[]): boolean {
  return globs.some((pattern) => matchesGlob(path, pattern));
}

function namesModule(specifier: string, module: string): boolean {
  return specifier === module || specifier.startsWith(`${module}/`);
}

function providerExportsUsed(
  imported: SourceImport,
  queryPackage: FrontendQueryBoundary['queryPackages'][number],
): string[] {
  const exports = queryPackage.providerExports ?? [];
  return imported.imported.filter((name) => exports.includes(name));
}

export async function inspectFrontendQueryBoundary(input: {
  root: string;
  declaration: FrontendQueryBoundary;
  files?: string[];
}): Promise<FrontendQueryFinding[]> {
  const root = resolve(input.root);
  const files = input.files ?? (await collectSourceFiles([root]));
  const findings: FrontendQueryFinding[] = [];
  const usedRawOwners = new Set<string>();
  const usedProviders = new Set<string>();
  const rawOwners = new Set(input.declaration.rawOwners.map((entry) => entry.path));
  const providers = new Set(input.declaration.providers.map((entry) => entry.path));

  const add = (
    kind: FrontendQueryFinding['kind'],
    file: string,
    line: number,
    detail: string,
  ): void => {
    findings.push({ kind, file, line, detail });
  };

  for (const absolute of files) {
    const file = normalPath(relative(root, resolve(absolute)));
    if (file.startsWith('../')) continue;
    const presentation = matches(file, input.declaration.presentation);
    const owner = matches(file, input.declaration.owners);
    if (presentation && owner) {
      add(
        'overlapping-boundary',
        file,
        1,
        'matches presentation and owner globs; one file cannot own and only present the same server state',
      );
    }
    const source = inspectFrontendQuerySource(absolute);
    if (presentation) {
      for (const line of source.inlineKeys) {
        add(
          'presentation-inline-key',
          file,
          line,
          `queryKey/mutationKey belongs in an owner matching ${input.declaration.owners.join(', ')}`,
        );
      }
    }

    for (const imported of source.imports) {
      const queryPackage = input.declaration.queryPackages.find((candidate) =>
        namesModule(imported.module, candidate.module),
      );
      if (queryPackage) {
        const providerExports = providerExportsUsed(imported, queryPackage);
        const isProviderUse = providerExports.length > 0;
        const importsQuerySurface =
          imported.imported.length === 0 ||
          imported.imported.some((name) => !providerExports.includes(name));
        if (isProviderUse) {
          if (providers.has(file)) usedProviders.add(file);
          else {
            add(
              'provider-outside-root',
              file,
              imported.line,
              `provider export from ${queryPackage.module} belongs in ${[...providers].join(', ') || 'a declared provider path'}`,
            );
          }
        }
        if (presentation) {
          add(
            'presentation-query-import',
            file,
            imported.line,
            `${queryPackage.module} belongs in an owner matching ${input.declaration.owners.join(', ')}`,
          );
          continue;
        }
        if (!owner && importsQuerySurface) {
          add(
            'query-outside-owner',
            file,
            imported.line,
            `${queryPackage.module} belongs in an owner matching ${input.declaration.owners.join(', ')}`,
          );
          continue;
        }
        if (owner && queryPackage.kind === 'raw') {
          if (rawOwners.has(file)) usedRawOwners.add(file);
          else {
            add(
              'raw-owner-not-allowed',
              file,
              imported.line,
              `raw package ${queryPackage.module} needs an exact rawOwners entry with a reason`,
            );
          }
        }
        continue;
      }

      if (
        input.declaration.apiClients.some((module) =>
          namesModule(imported.module, module),
        )
      ) {
        if (presentation) {
          add(
            'presentation-api-client',
            file,
            imported.line,
            `API client ${imported.module} belongs in an owner matching ${input.declaration.owners.join(', ')}`,
          );
        } else if (!owner) {
          add(
            'api-client-outside-owner',
            file,
            imported.line,
            `API client ${imported.module} belongs in an owner matching ${input.declaration.owners.join(', ')}`,
          );
        }
      }
    }
  }

  for (const entry of input.declaration.rawOwners) {
    if (!usedRawOwners.has(entry.path)) {
      add('stale-raw-owner', entry.path, 1, 'declared raw owner has no raw query import');
    }
  }
  for (const entry of input.declaration.providers) {
    if (!usedProviders.has(entry.path)) {
      add(
        'stale-provider',
        entry.path,
        1,
        'declared provider has no provider export import',
      );
    }
  }
  return findings.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.kind.localeCompare(right.kind),
  );
}
