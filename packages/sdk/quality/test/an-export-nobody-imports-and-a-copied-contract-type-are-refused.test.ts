import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { collectSourceFiles } from '../src/semantic-policy.ts';
import { findWorkspaceModuleFindings } from '../src/semantic-workspace-findings.ts';

const tempRoot = temporaryRoots();

/**
 * A workspace of three packages: `@w/core` publishes `src/index.ts`, `@w/app` depends on it,
 * `@w/built` publishes built output the tree does not hold, `@w/other` depends on nothing.
 */
async function workspace(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-workspace-modules-');
  const manifests: Record<string, object> = {
    'package.json': { name: 'w', private: true, workspaces: ['packages/*'] },
    'packages/core/package.json': { name: '@w/core', exports: { '.': './src/index.ts' } },
    'packages/app/package.json': {
      name: '@w/app',
      dependencies: { '@w/core': 'workspace:*' },
    },
    'packages/built/package.json': { name: '@w/built', main: './dist/index.js' },
    'packages/other/package.json': { name: '@w/other' },
  };
  for (const [name, content] of [
    ...Object.entries(manifests).map(([name, value]): [string, string] => [
      name,
      JSON.stringify(value),
    ]),
    ...Object.entries(files),
  ]) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  await mkdir(path.join(root, 'node_modules/@w'), { recursive: true });
  await symlink(
    path.join(root, 'packages/core'),
    path.join(root, 'node_modules/@w/core'),
  );
  await git(root, 'init', '-q');
  return root;
}

async function findings(root: string, rule: string): Promise<string[]> {
  const files = await collectSourceFiles([path.join(root, 'packages')], {
    policySources: true,
  });
  return (await findWorkspaceModuleFindings({ root, files }))
    .filter((finding) => finding.rule === rule)
    .map((finding) => `${path.relative(root, finding.file)}:${finding.line}`)
    .sort();
}

describe('unused-export', () => {
  test('names an export no module imports and no package publishes, and nothing else', async () => {
    const root = await workspace({
      'packages/core/src/index.ts':
        "export { used } from './lib.ts';\nexport * from './types.ts';\n",
      'packages/core/src/lib.ts': [
        'export const used = 1;',
        'export const unusedValue = 2;',
        'export function onlyHere() {}',
        'onlyHere();',
      ].join('\n'),
      'packages/core/src/types.ts': 'export interface Published { id: string }\n',
      'packages/app/src/main.ts': [
        "import { x } from './helper.ts';",
        "import * as all from './everything.ts';",
        "const lazy = await import('./lazy.ts');",
        "const { picked } = await import('./picked.ts');",
        "import { used } from '@w/core';",
        "import { make } from './shape.ts';",
        'console.log(x, all, lazy, picked, used, make);',
      ].join('\n'),
      'packages/app/src/helper.ts': 'export const x = 1;\nexport const y = 2;\n',
      'packages/app/src/everything.ts': 'export const a = 1;\nexport type B = string;\n',
      'packages/app/src/lazy.ts': 'export const whole = 1;\n',
      'packages/app/src/picked.ts': 'export const picked = 1;\nexport const left = 2;\n',
      'packages/app/src/barrel.ts': "export { deep } from './deep.ts';\n",
      'packages/app/src/deep.ts': 'export const deep = 1;\n',
      /* `make` is imported: a module inferring its type writes `Shape` and `Edge`, never `Spare`. */
      'packages/app/src/shape.ts': [
        'export interface Edge { length: number }',
        'interface Side { edge: Edge }',
        'export type Shape = { sides: Side[] };',
        'export interface Spare { unused: true }',
        'export function make(): Shape { return { sides: [] }; }',
      ].join('\n'),
      'packages/app/src/kept.ts': [
        '// unused-export: read by the deploy script through its file name',
        'export const keptOnPurpose = 1;',
        '// unused-export: nothing below is exported',
        'const internal = 2;',
        'console.log(internal);',
      ].join('\n'),
      'packages/app/src/runner.test.ts':
        /* A test that writes a program importing `generated` and runs it as another process. */
        [
          'export const fromATest = 1;',
          'const code = `import { generated } from $' + "{JSON.stringify('./gen.ts')}`;",
          'console.log(code);',
        ].join('\n'),
      'packages/app/src/gen.ts': 'export const generated = 1;\n',
      'packages/app/src/widget.ts': 'export const fromTemplate = 1;\n',
      'packages/app/src/View.vue':
        '<script setup lang="ts">\nimport { fromTemplate } from \'./widget.ts\';\n</script>\n',
      'packages/app/vite.config.ts': 'export const toolReads = 1;\n',
      'packages/app/app/page.tsx':
        'export const metadata = {};\nexport default function Page() { return null; }\n',
      'packages/built/src/index.ts': 'export const behindDist = 1;\n',
      /* A declaration file's import is a use; what it declares itself is not judged. */
      'packages/app/src/domain.ts':
        'export type Receipt = { id: string };\nexport type Unread = { id: string };\n',
      /* Reached through a re-export, and named without its extension as a consumer writes it. */
      'packages/app/src/delivery.ts': 'export type Delivered = { id: string };\n',
      'packages/app/src/models.ts': "export type { Delivered } from './delivery.ts';\n",
      'packages/app/src/types/prisma-json.d.ts': [
        "import type { Receipt } from '../domain.ts';",
        "import type { Delivered } from '../models';",
        'declare global { namespace PrismaJson { type Stored = Receipt; type Sent = Delivered; } }',
        'export type Ambient = 1;',
      ].join('\n'),
    });
    expect(await findings(root, 'unused-export')).toEqual([
      'packages/app/src/barrel.ts:1',
      'packages/app/src/deep.ts:1',
      'packages/app/src/domain.ts:2',
      'packages/app/src/helper.ts:2',
      'packages/app/src/kept.ts:3',
      'packages/app/src/picked.ts:2',
      'packages/app/src/shape.ts:4',
      'packages/core/src/lib.ts:2',
      'packages/core/src/lib.ts:3',
    ]);
  });

  test('an import of a module uses the same name of its platform files where React Native is, and no other name', async () => {
    const files = {
      'packages/app/src/main.ts': [
        "import { open } from './store';",
        "import { scan } from './camera.ts';",
        "import { only } from './haptics';",
        "export * from './text.ts';",
        "import { deep } from './barrel';",
        'console.log(open, scan, only, deep);',
      ].join('\n'),
      'packages/app/src/store.ts': 'export const open = 1;\n',
      'packages/app/src/store.ios.ts': 'export const open = 2;\nexport const dead = 3;\n',
      'packages/app/src/camera.ts': 'export const scan = 1;\n',
      'packages/app/src/camera.android.tsx': 'export const scan = 2;\n',
      'packages/app/src/camera.web.ts': 'export const scan = 3;\n',
      /* No file without a platform: the bundler takes one of these. */
      'packages/app/src/haptics.native.ts': 'export const only = 1;\n',
      'packages/app/src/barrel.ts': 'export const deep = 1;\n',
      'packages/app/src/barrel.ios.ts': "export { deep } from './deep.ts';\n",
      'packages/app/src/deep.ts': 'export const deep = 1;\nexport const left = 2;\n',
      'packages/app/src/text.ts': 'export const text = 1;\n',
    };
    const mobile = await workspace({
      ...files,
      'packages/other/package.json': JSON.stringify({
        name: '@w/other',
        dependencies: { 'react-native': '1.0.0' },
      }),
    });
    expect(await findings(mobile, 'unused-export')).toEqual([
      'packages/app/src/deep.ts:2',
      'packages/app/src/store.ios.ts:2',
      'packages/app/src/text.ts:1',
    ]);
    /* Without React Native nothing reads those files in place of others. */
    expect(await findings(await workspace(files), 'unused-export')).toContain(
      'packages/app/src/store.ios.ts:1',
    );
  });

  test('a module a tool configuration or the passport names by its path is used', async () => {
    const root = await workspace({
      '.passport.json': JSON.stringify({
        rules: { documentBlocks: { schemas: 'packages/app/src/blocks.ts' } },
      }),
      'packages/app/src/blocks.ts': 'export const documentBlockSchemas = {};\n',
      'packages/app/next.config.ts':
        "export default { turbopack: { resolveAlias: { '@development-seo': './src/seo.off.ts' } } };\n",
      'packages/app/src/seo.off.ts': 'export const seo = null;\n',
      'packages/app/src/seo.on.ts': 'export const seo = 1;\n',
    });
    expect(await findings(root, 'unused-export')).toEqual([
      'packages/app/src/seo.on.ts:1',
    ]);
  });

  test('a name a framework reads from a route is used, and so is what the route re-exports', async () => {
    const root = await workspace({
      /* Expo Router loads every module under app/ and reads ErrorBoundary and unstable_settings. */
      'packages/mobile/package.json': JSON.stringify({
        name: '@w/mobile',
        dependencies: { 'expo-router': '^6.0.0' },
      }),
      'packages/mobile/src/ui/ErrorBoundary.tsx':
        'export function ErrorBoundary() { return null; }\nexport const stray = 1;\n',
      'packages/mobile/app/(tabs)/chat.tsx': [
        "export { ErrorBoundary } from '../../src/ui/ErrorBoundary';",
        'export default function Chat() { return null; }',
      ].join('\n'),
      'packages/mobile/app/_layout.tsx':
        "export const unstable_settings = { initialRouteName: '(tabs)' };\nexport default function Layout() { return null; }\n",
      /* Outside app/ the same file is an ordinary module, and its unread export is refused. */
      'packages/mobile/src/screens/settings.tsx':
        'export const unstable_settings = {};\nexport default function Settings() { return null; }\n',
      /* A Next.js layout and not-found hand a framework names they take from other modules. */
      'packages/web/package.json': JSON.stringify({
        name: '@w/web',
        dependencies: { next: '^16.0.0' },
      }),
      'packages/web/src/lib/viewport.ts':
        'export const viewport = { themeColor: "#fff" };\nexport const unread = 1;\n',
      'packages/web/src/app/(unlocalized)/login/layout.tsx': [
        "export { viewport } from '../../../lib/viewport';",
        'export default function Layout() { return null; }',
      ].join('\n'),
      'packages/web/src/app/global-not-found.tsx':
        'export async function generateMetadata() { return {}; }\nexport default function G() { return null; }\n',
      'packages/web/src/app/not-found.tsx':
        "export { generateMetadata } from './global-not-found';\nexport default function N() { return null; }\n",
      /* A chain of re-exports no route reaches is refused at both of its ends. */
      'packages/web/src/lib/relay.ts':
        "export { unread as relayed } from './viewport';\n",
    });
    expect(await findings(root, 'unused-export')).toEqual([
      'packages/mobile/src/screens/settings.tsx:1',
      'packages/mobile/src/ui/ErrorBoundary.tsx:2',
      'packages/web/src/lib/relay.ts:1',
      'packages/web/src/lib/viewport.ts:2',
    ]);
  });

  test('release declaration modules loaded dynamically by DevKit are not flagged as unused-export', async () => {
    const root = await workspace({
      'package.json': JSON.stringify({
        name: 'w',
        private: true,
        workspaces: ['packages/*'],
        stitchdevkit: { releaseModule: 'ops/custom-release.ts' },
      }),
      'scripts/release/declaration.ts':
        'export const managedApplicationRelease = { id: "demo" };\n',
      'ops/custom-release.ts': 'export const staticSiteRelease = { id: "site" };\n',
      /* Negative control: a nested package file with the same suffix is NOT a repo-root declaration. */
      'packages/app/scripts/release/declaration.ts':
        'export const strayNestedRelease = 1;\n',
    });
    const files = await collectSourceFiles(
      [path.join(root, 'scripts'), path.join(root, 'ops'), path.join(root, 'packages')],
      { policySources: true },
    );
    const unused = (await findWorkspaceModuleFindings({ root, files }))
      .filter((finding) => finding.rule === 'unused-export')
      .map((finding) => `${path.relative(root, finding.file)}:${finding.line}`)
      .sort();
    expect(unused).toEqual(['packages/app/scripts/release/declaration.ts:1']);
  });

  test('compile-time *.typecheck.* files are not judged, while their imports keep targets used', async () => {
    const root = await workspace({
      'packages/app/src/persisted.ts': [
        'export interface PersistedRecord { id: string }',
        'export type PersistedKey = string;',
        'export function readPersisted(): PersistedRecord { return { id: "1" }; }',
        'export const unusedPeer = 1;',
      ].join('\n'),
      'packages/app/src/widget.tsx': [
        'export type WidgetProps = { label: string };',
        'export type WidgetTheme = "light" | "dark";',
        'export function Widget(_props: WidgetProps) { return null; }',
        'export const unusedWidgetPeer = 2;',
      ].join('\n'),
      'packages/app/src/persisted.typecheck.ts': [
        "import type { PersistedKey } from './persisted.ts';",
        "import { readPersisted, type PersistedRecord } from './persisted.ts';",
        'export function verifyPersistedTypes(_key: PersistedKey): PersistedRecord { return readPersisted(); }',
      ].join('\n'),
      'packages/app/src/widget.typecheck.tsx': [
        "import type { WidgetTheme } from './widget.tsx';",
        "import { Widget, type WidgetProps } from './widget.tsx';",
        'export function verifyWidgetTypes(props: WidgetProps, _theme: WidgetTheme) { return Widget(props); }',
      ].join('\n'),
      /* Negative control: a plain module named typecheck.ts without a leading dot is still judged. */
      'packages/app/src/typecheck.ts': 'export const ordinaryHelper = 1;\n',
    });

    expect(await findings(root, 'unused-export')).toEqual([
      'packages/app/src/persisted.ts:4',
      'packages/app/src/typecheck.ts:1',
      'packages/app/src/widget.tsx:4',
    ]);
  });
});

describe('shadowed-contract-type', () => {
  test('names a type a dependency of the workspace publishes, declared again', async () => {
    const root = await workspace({
      'packages/core/src/index.ts':
        "export * from './contract.ts';\ninterface Internal { a: string }\nexport type { Internal };\n",
      'packages/core/src/contract.ts':
        'export interface Ticket { id: string }\nexport type Status = "open" | "closed";\ninterface Local { a: 1 }\nexport { Local };\n',
      'packages/core/src/again.ts':
        'interface Ticket { id: number }\nexport const t: Ticket = { id: 1 };\n',
      'packages/app/src/copy.ts': [
        'interface Ticket { id: string }',
        "type Status = 'open' | 'closed';",
        'type Order = { id: string };',
        '// shadowed-contract-type: the wire form, before the core contract parses it',
        'enum Internal { A }',
        '// shadowed-contract-type: nothing below shadows anything',
        'type Mine = 1;',
        'export const use: [Ticket, Status, Order, Internal, Mine] | null = null;',
      ].join('\n'),
      'packages/other/src/copy.ts': 'export interface Ticket { id: string }\n',
    });
    const files = await collectSourceFiles([path.join(root, 'packages')], {
      policySources: true,
    });
    expect(
      (await findWorkspaceModuleFindings({ root, files })).find(
        (finding) => finding.rule === 'shadowed-contract-type',
      )?.detail,
    ).toStartWith(
      '"Ticket" is declared here, and @w/core, a workspace package this one depends on, publishes it: import it from @w/core instead',
    );
    expect(await findings(root, 'shadowed-contract-type')).toEqual([
      'packages/app/src/copy.ts:1',
      'packages/app/src/copy.ts:2',
      'packages/app/src/copy.ts:6',
    ]);
  });
});
