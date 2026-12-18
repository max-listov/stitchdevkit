import path from 'node:path';
import { buildPackageArtifact } from './package-artifact.ts';
import { devkitPackageRoot } from './package-root.ts';

const arguments_ = Bun.argv.slice(2);
const reviewTree = arguments_.includes('--review-tree');
const noCache = arguments_.includes('--no-cache');
const paths = arguments_.filter(
  (argument) => argument !== '--review-tree' && argument !== '--no-cache',
);
if (paths.length > 1 || paths.some((argument) => argument.startsWith('--')))
  throw new Error('package artifact arguments refused');
const outputRoot = path.resolve(devkitPackageRoot, paths[0] ?? 'dist/package');
const artifact = await buildPackageArtifact({
  packageRoot: devkitPackageRoot,
  outputRoot,
  ...(reviewTree ? { provenance: 'review-tree' } : {}),
  ...(noCache ? { libraryCacheRoot: null } : {}),
});

console.log(`✓ package artifact: ${artifact.archivePath}`);
console.log(`✓ package manifest: ${artifact.manifestPath}`);
