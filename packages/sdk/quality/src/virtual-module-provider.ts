import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import { readDeclaredRepositoryFile } from './repository-declared-file.ts';
import {
  type ImportBoundaryOptions,
  ImportBoundaryOptionsSchema,
} from './virtual-module-contract.ts';

function syntax(file: string, bytes: Buffer) {
  const parsed = parseSync(file, bytes.toString('utf8'));
  if (parsed.errors.length)
    throw new AggregateError(parsed.errors, `virtual-module-invalid-syntax: ${file}`);
  return parsed.program.body;
}

function owningManifest(root: string, file: string): string {
  let directory = path.dirname(path.resolve(root, file));
  for (;;) {
    const manifest = path.join(directory, 'package.json');
    if (existsSync(manifest)) return manifest;
    if (directory === root)
      throw new Error(`virtual-module-missing-package-boundary: ${file}`);
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error(`virtual-module-outside-root: ${file}`);
    directory = parent;
  }
}

/** Validates all entries, including unused ones; no malformed declaration silently grants access. */
export async function declaredVirtualModules(
  raw: ImportBoundaryOptions,
): Promise<ReadonlyMap<string, string>> {
  const input = ImportBoundaryOptionsSchema.parse(raw);
  const root = path.resolve(input.root);
  const allowed = new Map<string, string>();
  for (const entry of input.virtualModules ?? []) {
    const fail = (reason: string): never => {
      throw new Error(`virtual-module-provider-invalid: ${entry.specifier}: ${reason}`);
    };
    if (allowed.has(entry.specifier)) fail('duplicate specifier');
    const provider = path.resolve(root, entry.provider);
    await readDeclaredRepositoryFile(root, entry.provider);
    const config = syntax(
      entry.bundlerConfig,
      await readDeclaredRepositoryFile(root, entry.bundlerConfig),
    );
    const declaration = syntax(
      entry.declaration,
      await readDeclaredRepositoryFile(root, entry.declaration),
    );
    const owner = owningManifest(root, entry.bundlerConfig);
    if (
      owningManifest(root, entry.provider) !== owner ||
      owningManifest(root, entry.declaration) !== owner
    )
      fail('provider, config and declaration must belong to the same package boundary');
    const wired = config.some((node) => {
      if (
        node.type !== 'ImportDeclaration' ||
        node.importKind === 'type' ||
        !node.source.value.startsWith('.')
      )
        return false;
      if (
        node.specifiers.length > 0 &&
        node.specifiers.every(
          (binding) =>
            binding.type === 'ImportSpecifier' && binding.importKind === 'type',
        )
      )
        return false;
      const target = path.resolve(
        path.dirname(path.join(root, entry.bundlerConfig)),
        node.source.value,
      );
      // Explicit source files and conventional extensionless source imports are bounded here.
      return (
        ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.js']
          .map((extension) => target + extension)
          .find((candidate) => {
            const info = lstatSync(candidate, { throwIfNoEntry: false });
            return info !== undefined && !info.isDirectory();
          }) === provider
      );
    });
    if (!wired) fail('bundler config must statically import the runtime provider');
    const external = declaration.some(
      (node) =>
        node.type.startsWith('Import') ||
        node.type.startsWith('Export') ||
        node.type === 'TSImportEqualsDeclaration' ||
        node.type === 'TSExportAssignment' ||
        node.type === 'TSNamespaceExportDeclaration',
    );
    if (
      external ||
      !declaration.some(
        (node) =>
          node.type === 'TSModuleDeclaration' &&
          node.declare &&
          node.id.type === 'Literal' &&
          node.id.value === entry.specifier,
      )
    )
      fail(
        'declaration must contain the exact top-level ambient module, not an augmentation',
      );
    allowed.set(entry.specifier, owner);
  }
  return allowed;
}
