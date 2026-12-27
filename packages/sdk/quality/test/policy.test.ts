import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import type { PolicyDeclaration } from '../src/policy-declaration.ts';
import { materialisePolicy, packagePluginNames } from '../src/policy-plugins.ts';
import {
  materialiseRestrictedImports,
  RESTRICTED_IMPORTS_FILE,
  renderRestrictedImports,
} from '../src/policy-restricted-imports.ts';

const tempRoot = temporaryRoots();

const ROOT = resolve(import.meta.dir, '..');
const DEVKIT_ROOT = resolve(devkitPackageRoot, '../..');
const BIOME = resolve(DEVKIT_ROOT, 'node_modules/.bin/biome');
const BIOME_CONFIG = resolve(DEVKIT_ROOT, 'biome.json');
const BIOME_CORE_CONFIG = resolve(ROOT, 'configs/biome-core.json');

/**
 * A project that declares its own boundaries, which is the only way a boundary
 * exists at all: the shipped rules carry no directory names. The declaration is
 * materialised exactly as a consumer materialises it.
 */
async function lintDeclaredProjectBatch(input: {
  files: ReadonlyArray<{ relativePath: string; source: string }>;
  boundaries: PolicyDeclaration['boundaries'];
}): Promise<{ exitCode: number; output: string; diagnosedPaths: ReadonlySet<string> }> {
  const projectRoot = await tempRoot('devkit-quality-project-');
  const declaration: PolicyDeclaration = {
    biomeProfile: 'strict',
    deferred: {
      'no-mkdir-mode.grit': 'not under test',
      'no-shadowed-global-process.grit': 'not under test',
      'no-write-file-mode.grit': 'not under test',
    },
    boundaries: input.boundaries,
  };
  const materialised = materialisePolicy({ declaration, packageRoot: ROOT });
  await mkdir(resolve(projectRoot, '.devkit/plugins'), { recursive: true });
  for (const [name, content] of materialised) {
    await writeFile(resolve(projectRoot, '.devkit/plugins', name), content);
  }
  const restricted = resolve(projectRoot, '.devkit/plugins', RESTRICTED_IMPORTS_FILE);
  await writeFile(
    restricted,
    renderRestrictedImports({
      biomeProfile: 'strict',
      deferred: {},
      boundaries: input.boundaries,
    }),
  );
  await writeFile(
    resolve(projectRoot, 'biome.json'),
    JSON.stringify({
      extends: [resolve(ROOT, 'configs/biome.json'), restricted],
      plugins: [
        ...[...materialised.keys()].map((name) =>
          resolve(projectRoot, '.devkit/plugins', name),
        ),
        ...packagePluginNames({ declaration, packageRoot: ROOT }).map((name) =>
          resolve(ROOT, 'plugins', name),
        ),
      ],
    }),
  );
  const fixtures: string[] = [];
  for (const entry of input.files) {
    const fixture = resolve(projectRoot, entry.relativePath);
    await mkdir(resolve(fixture, '..'), { recursive: true });
    await writeFile(fixture, entry.source);
    fixtures.push(fixture);
  }
  const { exitCode, stdout, stderr } = await runProcess(
    [
      BIOME,
      'lint',
      '--reporter=github',
      '--max-diagnostics=none',
      '--only=plugin',
      '--only=style/noRestrictedImports',
      `--config-path=${resolve(projectRoot, 'biome.json')}`,
      ...fixtures,
    ],
    projectRoot,
  );
  const output = `${stdout}${stderr}`;
  const diagnosedPaths = new Set<string>();
  for (const line of output.split('\n')) {
    const match = /^::(?:error|warning)\s+[^:]*,file=([^,]+),/u.exec(line);
    if (match?.[1]) diagnosedPaths.add(resolve(projectRoot, match[1]));
  }
  const relativeDiagnosed = new Set<string>();
  for (const entry of input.files) {
    if (diagnosedPaths.has(resolve(projectRoot, entry.relativePath))) {
      relativeDiagnosed.add(entry.relativePath);
    }
  }
  return { exitCode, output, diagnosedPaths: relativeDiagnosed };
}

async function lintDeclaredProject(input: {
  source: string;
  relativePath: string;
  boundaries: PolicyDeclaration['boundaries'];
}): Promise<{ exitCode: number; output: string }> {
  const result = await lintDeclaredProjectBatch({
    files: [{ relativePath: input.relativePath, source: input.source }],
    boundaries: input.boundaries,
  });
  return { exitCode: result.exitCode, output: result.output };
}

async function lintPlugin(
  source: string,
  extension = 'tsx',
  relativePath = `fixture.${extension}`,
): Promise<{ exitCode: number; output: string }> {
  const fixtureDirectory = await mkdtemp(resolve(ROOT, '.quality-fixture-'));
  const fixture = resolve(fixtureDirectory, relativePath);

  try {
    await mkdir(resolve(fixture, '..'), { recursive: true });
    await writeFile(fixture, source);
    const { exitCode, stdout, stderr } = await runProcess(
      [
        BIOME,
        'lint',
        '--only=plugin',
        /* The raw-dependency ban is a configured rule, not a plugin: see below. */
        '--only=style/noRestrictedImports',
        `--config-path=${BIOME_CONFIG}`,
        fixture,
      ],
      ROOT,
    );
    return { exitCode, output: `${stdout}${stderr}` };
  } finally {
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}

async function lintRule(
  source: string,
  rule: string,
  extension = 'ts',
  configPath = BIOME_CONFIG,
): Promise<{ exitCode: number; output: string }> {
  const fixtureDirectory = await mkdtemp(resolve(ROOT, '.quality-fixture-'));
  const fixture = resolve(fixtureDirectory, `fixture.${extension}`);

  try {
    await writeFile(fixture, source);
    const { exitCode, stdout, stderr } = await runProcess(
      [BIOME, 'lint', `--only=${rule}`, `--config-path=${configPath}`, fixture],
      ROOT,
    );
    return { exitCode, output: `${stdout}${stderr}` };
  } finally {
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}

describe('ML quality Biome plugins', () => {
  test('core rejects an import after a statement', async () => {
    const result = await lintRule(
      `const before = true;\nimport { z } from 'zod';\nexport { before, z };`,
      'style/useImportsFirst',
      'ts',
      BIOME_CORE_CONFIG,
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('import');
  });

  test('rejects direct aliases of canonical types', async () => {
    const result = await lintPlugin(
      `
      type Local = Canonical;
      export type Public = Shared;
      type Qualified = Domain.Model;
    `,
      'ts',
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.output.match(/Use the canonical type directly/g)).toHaveLength(3);
  });

  test('allows aliases that define a new type expression', async () => {
    const result = await lintPlugin(`
      type Identifier = string;
      type Nullable = Canonical | null;
      type Collection = Canonical[];
      type Projection = Pick<Canonical, 'id'>;
      type Shape = { id: string };
    `);

    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain('Use the canonical type directly');
  });

  test('rejects assertions of a type and lets `as const` pass', async () => {
    const result = await lintPlugin(
      `
      const one = value as Model;
      const two = <Model>value;
      const three = { kind: 'read' } as const;
      const four = ['a', 'b'] as const;
      const five = 'read' as const as string;
    `,
      'ts',
    );

    expect(result.exitCode).not.toBe(0);
    expect(
      result.output.match(/instead of assert|instead of using a TypeScript assertion/g),
    ).toHaveLength(3);
  });

  test('rejects multiline assertions without confusing satisfies or predicates', async () => {
    const rejected = await lintPlugin(
      `
      const asserted = [
        'quality:check',
        'release:check',
      ] as Checks;

      const narrowed = [
        'quality:check',
      ] as const;

      const model = value as
        Model;
    `,
      'ts',
    );
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.output.match(/instead of assert/g)).toHaveLength(2);

    const accepted = await lintPlugin(
      `
      const config = { mode: 'strict' } satisfies Config;
      function isModel(value: unknown): value is Model {
        return typeof value === 'object' && value !== null;
      }
    `,
      'ts',
    );
    expect(accepted.exitCode).toBe(0);
  });

  test('allows source values that are typed without assertions', async () => {
    const result = await lintPlugin(`
      const value: Model = createModel();
      const config = { mode: 'strict' } satisfies Config;
    `);

    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain('Fix the source type');
  });

  test('rejects inline contract schemas', async () => {
    const result = await lintPlugin(`
      const contract = defineContract({ prefix: 'items', scope: 'admin' }, {
        get: { input: z.object({ id: z.string() }) },
      });
    `);
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('Import a named shared schema');
  });

  test('rejects raw UI primitives outside the UI boundary', async () => {
    const result = await lintPlugin(`
      export function Feature() {
        return <section><button>Save</button><input /><select /><textarea /></section>;
      }
    `);

    expect(result.exitCode).not.toBe(0);
    expect(result.output.match(/Use the project UI primitive/g)).toHaveLength(4);
  });

  test('rejects Sparkles imports', async () => {
    const result = await lintPlugin(`
      import { Bot, Sparkles, SparklesIcon as Magic } from 'lucide-react';
      export const icons = [Bot, Sparkles, Magic];
    `);

    expect(result.exitCode).not.toBe(0);
    expect(result.output.match(/domain-specific AI icon/g)).toHaveLength(2);
  });

  test('rejects named empty domain defaults', async () => {
    const result = await lintPlugin(`
      function one(stats: OfferStats = EMPTY_OFFER_STATS) {}
      function two(model: Model = createEmptyModel()) {}
    `);

    expect(result.exitCode).not.toBe(0);
    expect(result.output.match(/Require the/g)).toHaveLength(2);
  });

  test('rejects runtime imports but permits explicit Next.js code splitting', async () => {
    const result = await lintPlugin(`
      const service = await import('./service');
      const Modal = dynamic(() => import('./Modal'));
      const adapter = await loadOnDemand(() => import('./adapter'));
      const Settings = lazy(() => import('./Settings'));
      const Billing = React.lazy(() => import('./Billing'));
    `);

    expect(result.exitCode).not.toBe(0);
    expect(result.output.match(/Use a static import/g)).toHaveLength(1);
  });

  /*
   * A mode for the group or others is narrowed by the umask without a word, so the rule names what
   * sets it exactly — and no longer the write-then-chmod order, which leaves the data readable in
   * between. A mode for the owner alone is not narrowed, and creating with it is the order without
   * that window, so it passes.
   */
  test('a mode the umask masks names what a product can call to set it exactly', async () => {
    const result = await lintPlugin(
      `
      await writeFile(file, data, { mode: 0o644 });
      await mkdir(directory, { mode: 0o750 });
      await writeFile(secret, data, { mode: 0o600 });
      await mkdir(privateDirectory, { mode: 0o700 });
      await writeFile(file, data);
      await mkdir(directory, { recursive: true, mode });
      await writeFile(file, data, { mode });
      await mkdir(directory, { recursive: true });
    `,
      'ts',
    );

    expect(result.exitCode).not.toBe(0);
    /* A mode held in a variable is not known to be the owner's alone, written in full or short. */
    expect(result.output.match(/masked by the process umask/g)).toHaveLength(4);
    expect(result.output).toContain(
      'writeFileAtomic or writeFileAtomicSync from stitchkit/files',
    );
    expect(result.output).toContain('writeFileExactMode');
    expect(result.output).toContain('mkdirExactMode');
    expect(result.output).toContain('Do not write first and chmod after');
  });

  test('rejects inline presentation styles', async () => {
    const result = await lintPlugin(`
      export function Feature() {
        return <div style={{ color: 'red' }}>Content</div>;
      }
    `);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('semantic token');
    /* The diagnostic must offer the way out for a class that loses a cascade
     * fight, or the only remaining answers are inline, a lie, or a disabled
     * file — which is what one consumer reached for. */
    expect(result.output).toContain('cascade layer');
  });

  /*
   * Property names are not listed and a second property does not end the match:
   * both were how real debt stayed invisible. What decides now is whether a
   * class could have carried the value.
   */
  test('rejects a style object a class could have carried', async () => {
    const cases = [
      '<div style={{ top: 57, bottom: 0 }} />',
      "<div style={{ textShadow: '0 0 60px rgba(0,0,0,.5)' }} />",
      "<div style={{ cursor: visible ? 'auto' : 'none' }} />",
      "<div style={{ position: 'absolute', top: 0, left: 0, zIndex: 40 }} />",
      '<div style={{ opacity: 0.5 }} />',
      '<div style={{ marginTop: -8 }} />',
      '<div style={{ width: `120px` }} />',
    ];

    for (const markup of cases) {
      const result = await lintPlugin(`export function Feature() { return ${markup}; }`);
      expect([markup, result.exitCode !== 0]).toEqual([markup, true]);
    }
  });

  /*
   * No class exists for a position Floating UI computed or a transform dnd-kit
   * produced, so the only answer a diagnostic here could get is a wrapper that
   * returns its argument. A rule answered by ritual teaches people to stop
   * reading rules, so these are simply not its business.
   */
  /* Assembled so this fixture is not itself a string holding a placeholder. */
  const INTERPOLATION = `$${'{progress}'}`;

  test('leaves a style the runtime computed alone', async () => {
    const cases = [
      '<div style={{ width: size, height: size }} />',
      '<div style={floatingStyles} />',
      '<div style={{ ...base, zIndex: 4 }} />',
      '<div style={{ minHeight, maxHeight: 120 }} />',
      `<div style={{ width: \`${INTERPOLATION}%\` }} />`,
      "<div style={{ color: dark ? 'white' : accent }} />",
    ];

    for (const markup of cases) {
      const result = await lintPlugin(`export function Feature() { return ${markup}; }`);
      expect([markup, result.exitCode]).toEqual([markup, 0]);
    }
  });

  test('allows a runtime-computed style through either declared wrapper', async () => {
    const wrapped = await lintPlugin(
      'export function Feature() { return <div style={dynamicStyle({ width: w })} />; }',
    );
    const nested = await lintPlugin(
      'export function Feature() { return <div style={{ width: dynamicStyle(w) }} />; }',
    );
    const motion = await lintPlugin(
      'export function Feature() { return <div style={motionStyle({ opacity: o })} />; }',
    );

    expect([wrapped.exitCode, nested.exitCode, motion.exitCode]).toEqual([0, 0, 0]);
  });

  test('judges an attribute the formatter broke across lines exactly as one line', async () => {
    const object = "{ fontSize: 15, margin: 0, color: '#aaa' }";
    const single = await lintPlugin(
      `export function A() { return <div style={${object}} />; }`,
    );
    const wrapped = await lintPlugin(
      `export function B() {
         return (
           <div
             style={{
               fontSize: 15,
               margin: 0,
               color: '#aaa',
             }}
           />
         );
       }`,
    );
    /* The runtime wrapper must survive the same reformatting. */
    const wrappedRuntime = await lintPlugin(
      `declare function dynamicStyle<T>(value: T): T;
       export function C() {
         return (
           <div
             style={dynamicStyle({
               top: 0,
               left: 0,
             })}
           />
         );
       }`,
    );

    expect(single.exitCode).not.toBe(0);
    expect(wrapped.exitCode).not.toBe(0);
    expect(wrappedRuntime.exitCode).toBe(0);
  });

  test('judges style on a DOM element and never on a component prop', async () => {
    const dom = await lintPlugin(
      'export function A() { return <div style={{ fontSize: 15, margin: 0 }} />; }',
    );
    /* `style` here is BaseHandle's own prop — it was anchor data, and no class
     * the rule could name would ever reach the node it styles. */
    const component = await lintPlugin(
      `declare const BaseHandle: (p: { style?: unknown }) => null;
       export function B() {
         return <BaseHandle style={{ left: '50%', transform: 'translate(-50%, -50%)' }} />;
       }`,
    );
    /* A DOM element nested inside a component is still a DOM element. */
    const nested = await lintPlugin(
      `declare const Card: (p: { children?: unknown }) => null;
       export function C() {
         return (
           <Card>
             <span style={{ padding: 8 }} />
           </Card>
         );
       }`,
    );

    expect(dom.exitCode).not.toBe(0);
    expect(component.exitCode).toBe(0);
    expect(nested.exitCode).not.toBe(0);
  });

  test('a declared boundary exempts both style rules, and nothing else does', async () => {
    const boundaries = {
      uiPrimitives: ['packages/ui', 'src/components/ui', 'packages/starter/sdk'],
      mcpAdapter: [],
      apiPathPrefix: null,
    };
    const inside = [
      'packages/ui/src/Input.tsx',
      'src/components/ui/Button.tsx',
      'packages/starter/sdk/core/provider.tsx',
    ];
    for (const relativePath of inside) {
      const styled = await lintDeclaredProject({
        source: 'export function P() { return <div style={{ padding: 16 }} />; }',
        relativePath,
        boundaries,
      });
      const primitive = await lintDeclaredProject({
        source: 'export function P() { return <button type="button" />; }',
        relativePath,
        boundaries,
      });
      expect(styled.exitCode).toBe(0);
      expect(primitive.exitCode).toBe(0);
    }

    /* One directory outside the declaration, judged by both rules. */
    const outsideStyled = await lintDeclaredProject({
      source: 'export function P() { return <div style={{ padding: 16 }} />; }',
      relativePath: 'src/features/Panel.tsx',
      boundaries,
    });
    const outsidePrimitive = await lintDeclaredProject({
      source: 'export function P() { return <button type="button" />; }',
      relativePath: 'src/features/Panel.tsx',
      boundaries,
    });
    expect(outsideStyled.exitCode).not.toBe(0);
    expect(outsidePrimitive.exitCode).not.toBe(0);

    /* The same file with no boundary declared at all is judged too: an empty
     * declaration must not read as "exempt everything". */
    const undeclared = await lintDeclaredProject({
      source: 'export function P() { return <button type="button" />; }',
      relativePath: 'packages/ui/src/Input.tsx',
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
    });
    expect(undeclared.exitCode).not.toBe(0);
  });

  test('an import the formatter wrapped still names the render target', async () => {
    /* Twelve names do not fit a line; the formatter wraps them, and the module
     * was still an email. Reading the statement with `.` stopped at the first
     * newline and one consumer's email stopped being exempt. */
    const wrapped = await lintPlugin(
      `import {
         Body,
         Button,
         Column,
         Container,
         Head,
         Html,
         Img,
         Row,
         Section,
         Text,
       } from '@react-email/components';
       export function Layout() {
         return <Body><div style={{ padding: 24, color: '#111111' }} /></Body>;
       }`,
      'tsx',
      'packages/emails/components/EmailContainer.tsx',
    );
    const inline = await lintPlugin(
      `import { Section, Text } from '@react-email/components';
       export function Layout() {
         return <Section><div style={{ padding: 24, color: '#111111' }} /></Section>;
       }`,
      'tsx',
      'packages/emails/components/Short.tsx',
    );
    /* The same wrapping on the Satori boundary, which shares this clause. */
    const wrappedOg = await lintPlugin(
      `import {
         ImageResponse,
       } from 'next/og';
       export function GET() {
         return new ImageResponse(<div style={{ display: 'flex', padding: 8 }} />);
       }`,
      'tsx',
      'src/app/api/og/route.tsx',
    );

    expect(wrapped.exitCode).toBe(0);
    expect(inline.exitCode).toBe(0);
    expect(wrappedOg.exitCode).toBe(0);
  });

  test('an email is exempt by what it imports, not by the folder it sits in', async () => {
    const email = await lintPlugin(
      `import { Section, Text } from '@react-email/components';
       export function Welcome() {
         return (
           <Section style={{ padding: '24px 32px' }}>
             <div style={{ fontSize: 15, color: '#111111' }}>
               <Text>hello</Text>
             </div>
           </Section>
         );
       }`,
      'tsx',
      'packages/emails/emails/welcome.tsx',
    );
    /* Same folder, no email runtime: an ordinary component is judged. */
    const neighbour = await lintPlugin(
      'export function Banner() { return <div style={{ fontSize: 15 }} />; }',
      'tsx',
      'packages/emails/emails/banner.tsx',
    );

    expect(email.exitCode).toBe(0);
    expect(neighbour.exitCode).not.toBe(0);
  });

  test('allows inline style in a Satori render tree, anywhere in that module', async () => {
    const construction = await lintPlugin(
      `import { ImageResponse } from 'next/og';
       export function GET() {
         return new ImageResponse(<div style={{ display: 'flex', color: '#fff' }} />, {
           width: 1200,
         });
       }`,
      'tsx',
      'src/app/api/og/route.tsx',
    );
    /* A helper of that module is the same render tree, not browser markup. */
    const helper = await lintPlugin(
      `import { ImageResponse } from 'next/og';
       function Badge() { return <div style={{ display: 'flex', fontSize: 18 }} />; }
       export function GET() { return new ImageResponse(<Badge />, { width: 1200 }); }`,
      'tsx',
      'src/app/api/og/route.tsx',
    );
    const vercelOg = await lintPlugin(
      `import { ImageResponse } from '@vercel/og';
       export function GET() { return new ImageResponse(<div style={{ display: 'flex' }} />); }`,
      'tsx',
      'src/app/api/card/route.tsx',
    );
    /* Real OG markup is always multi-line; the boundary must survive that. */
    const multiline = await lintPlugin(
      `import { ImageResponse } from 'next/og';
       export function GET() {
         return new ImageResponse(
           <div
             style={{
               display: 'flex',
               background: '#0a0a0a',
               padding: '64px 72px',
             }}
           />,
           { width: 1200 },
         );
       }`,
      'tsx',
      'src/app/api/og/route.tsx',
    );
    /* The same path, without the boundary: an ordinary component is checked. */
    const browser = await lintPlugin(
      `import type { NextRequest } from 'next/server';
       const doc = 'see next/og for details';
       export function Card(_r: NextRequest) {
         return <div style={{ display: 'flex', color: '#fff' }}>{doc}</div>;
       }`,
      'tsx',
      'src/app/api/og/route.tsx',
    );

    expect(construction.exitCode).toBe(0);
    expect(helper.exitCode).toBe(0);
    expect(vercelOg.exitCode).toBe(0);
    expect(multiline.exitCode).toBe(0);
    expect(browser.exitCode).not.toBe(0);
  });

  test('allows inline style and raw primitives in an @opentui module by import', async () => {
    const reactImport = await lintPlugin(
      `import { useKeyboard } from '@opentui/react';
       export function Panel() {
         useKeyboard(() => {});
         return (
           <box style={{ flexDirection: 'column', padding: 1 }}>
             <input />
             <select />
             <textarea />
             <button />
           </box>
         );
       }`,
      'tsx',
      'src/terminal/panel.tsx',
    );
    const wrappedImport = await lintPlugin(
      `import {
         BoxRenderable,
         TextRenderable,
       } from '@opentui/core';
       export const kinds = [BoxRenderable, TextRenderable];
       export function Screen() {
         return (
           <box style={{ flexDirection: 'column' }}>
             <input />
           </box>
         );
       }`,
      'tsx',
      'src/terminal/screen.tsx',
    );
    const typeImport = await lintPlugin(
      `import type { BoxProps } from '@opentui/react';
       export function Summary(_props: BoxProps) {
         return (
           <box style={{ flexDirection: 'column' }}>
             <select />
           </box>
         );
       }`,
      'tsx',
      'src/terminal/summary.tsx',
    );
    /* Same path without the terminal runtime: an ordinary web module stays judged by both rules. */
    const ordinary = await lintPlugin(
      `export function WebForm() {
         return (
           <div style={{ padding: 8 }}>
             <input />
           </div>
         );
       }`,
      'tsx',
      'src/terminal/web-form.tsx',
    );

    expect(reactImport.exitCode).toBe(0);
    expect(wrappedImport.exitCode).toBe(0);
    expect(typeImport.exitCode).toBe(0);
    expect(ordinary.exitCode).not.toBe(0);
    expect(ordinary.output).toContain('semantic token');
    expect(ordinary.output).toContain('Use the project UI primitive');
  });

  test('keeps @jsxImportSource react under both rules', async () => {
    const reactPragma = await lintPlugin(
      `/** @jsxImportSource react */
       import { useState } from 'react';
       export function DomForm() {
         const [value] = useState('');
         return (
           <div style={{ padding: 8 }}>
             <input value={value} />
           </div>
         );
       }`,
      'tsx',
      'src/terminal/dom-form.tsx',
    );
    const stringMention = await lintPlugin(
      `export function Docs() {
         const note = '/** @jsxImportSource @opentui/react */';
         return (
           <div style={{ padding: 8 }}>
             <input placeholder={note} />
           </div>
         );
       }`,
      'tsx',
      'src/terminal/docs.tsx',
    );

    expect(reactPragma.exitCode).not.toBe(0);
    expect(reactPragma.output).toContain('semantic token');
    expect(reactPragma.output).toContain('Use the project UI primitive');
    expect(stringMention.exitCode).not.toBe(0);
    expect(stringMention.output).toContain('semantic token');
    expect(stringMention.output).toContain('Use the project UI primitive');
  });

  test('judges the style of an element of HTML alone, however the module chooses its renderer', async () => {
    const pragmaOnly = await lintPlugin(
      `/** @jsxImportSource @opentui/react */
       export function StatusPanel() {
         return (
           <box style={{ flexDirection: 'column', gap: 1 }}>
             <text style={{ fg: 'red' }}>ready</text>
             <scrollbox style={{ height: 4 }} />
           </box>
         );
       }`,
      'tsx',
      'src/terminal/status-panel.tsx',
    );
    const pragmaBeforeImport = await lintPlugin(
      `/** @jsxImportSource @opentui/react */
       import { useState } from 'react';
       export function PromptPanel() {
         const [value] = useState('');
         return (
           <box style={{ flexDirection: 'column' }}>
             {value}
           </box>
         );
       }`,
      'tsx',
      'src/terminal/prompt-panel.tsx',
    );
    /* Every element of the page is judged as before, a drawn one included. */
    const judged = [
      'a',
      'button',
      'div',
      'h2',
      'li',
      'section',
      'span',
      'td',
      'svg',
      'path',
    ];
    const page = await Promise.all(
      judged.map((tag) =>
        lintPlugin(
          `export function Part() { return <${tag} style={{ padding: 8 }} />; }`,
          'tsx',
          `src/page/${tag}.tsx`,
        ),
      ),
    );

    expect(pragmaOnly.exitCode).toBe(0);
    expect(pragmaBeforeImport.exitCode).toBe(0);
    for (const { output } of page) expect(output).toContain('semantic token');
  });

  test('requires an explicit reason for query invalidation', async () => {
    const invalid = await lintPlugin(`
      queryClient.invalidateQueries({ queryKey: PROJECT_QUERY_KEY });
    `);
    const valid = await lintPlugin(`
      // biome-ignore lint/plugin/require-query-invalidation-reason: The server recalculates a projection absent from the mutation response.
      queryClient.invalidateQueries({ queryKey: PROJECT_QUERY_KEY });
    `);

    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.output).toContain('Prefer setQueryData');
    expect(valid.exitCode).toBe(0);
  });

  test('enforces the strict StitchKit consumer boundary', async () => {
    const result = await lintPlugin(`
      import { defineContract } from 'stitchkit';
      import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
      import * as McpTypes from '@modelcontextprotocol/sdk/types.js';
      import McpTransport from '@modelcontextprotocol/sdk/transport.js';

      const contract = defineContract({ prefix: 'items', scope: 'admin' }, {
        list: { method: 'GET', path: '/', input: ListItemsSchema },
      });
    `);

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('application-bound defineContract');
    expect(result.output.match(/StitchKit's public tool exports/g)).toHaveLength(3);
  });

  /*
   * A rule sees one file and the factory lives in another, so the transports an endpoint without
   * `expose` gets are declared once, on the factory, and judged there. Judging the factory is enough
   * only while the plain `defineContract` cannot be reached and the factory cannot be hidden under
   * another name, so both are refused below.
   */
  test('judges endpoint exposure on the contract factory, once', async () => {
    const endpoints = `{
        list: { method: 'GET', path: '/', input: ListItemsSchema },
        read: { method: 'GET', path: '/:id', input: ReadItemSchema },
      }`;
    const configured = await lintPlugin(`
      import { createContractFactory } from 'stitchkit';

      export const { defineContract } = createContractFactory<AppScope>().configure({
        toolExposure: { default: ['HTTP', 'CLI'] },
      });
      export const items = defineContract({ prefix: 'items', scope: 'admin' }, ${endpoints});
    `);
    const unconfigured = await lintPlugin(`
      import { createContractFactory } from 'stitchkit';

      export const { defineContract } = createContractFactory<AppScope>();
      export const items = defineContract({ prefix: 'items', scope: 'admin' }, ${endpoints});
    `);
    const split = await lintPlugin(`
      const factory = createContractFactory<AppScope>();
      export const { defineContract } = factory.configure({ toolExposure: { default: ['HTTP'] } });
    `);

    expect(configured.exitCode).toBe(0);
    expect(unconfigured.exitCode).not.toBe(0);
    expect(unconfigured.output.match(/Configure the contract factory/g)).toHaveLength(1);
    expect(unconfigured.output).toContain('published on HTTP, MCP and AGENT');
    expect(split.output.match(/Configure the contract factory/g)).toHaveLength(1);
  });

  /*
   * StitchKit refuses `expose` on an endpoint that answers with its own `Response` (`rawResponse`):
   * it is HTTP-only by what it is. The rule asks nothing of the endpoint, so such an endpoint
   * without `expose` passes on a configured factory, and an ordinary JSON endpoint on an
   * unconfigured one is still refused.
   */
  test('an HTTP-only raw response needs no expose of its own', async () => {
    const endpoints = `{
        download: { method: 'GET', path: '/:id/file', input: ReadItemSchema, rawResponse: true, contentType: 'application/pdf' },
      }`;
    const configured = await lintPlugin(`
      import { createContractFactory } from 'stitchkit';

      export const { defineContract } = createContractFactory<AppScope>().configure({
        toolExposure: { default: ['HTTP', 'MCP'] },
      });
      export const files = defineContract({ prefix: 'files', scope: 'user' }, ${endpoints});
    `);
    const unconfigured = await lintPlugin(`
      import { createContractFactory } from 'stitchkit';

      export const { defineContract } = createContractFactory<AppScope>();
      export const items = defineContract({ prefix: 'items', scope: 'user' }, {
        list: { method: 'GET', path: '/', input: ListItemsSchema },
      });
    `);

    expect(configured.exitCode).toBe(0);
    expect(configured.output).not.toContain('expose');
    expect(unconfigured.exitCode).not.toBe(0);
    expect(unconfigured.output.match(/Configure the contract factory/g)).toHaveLength(1);
  });

  test('refuses the plain defineContract however it is imported', async () => {
    for (const source of [
      "import { defineContract } from 'stitchkit';",
      "import { z, defineContract as define } from 'stitchkit/contract';",
      "import type { defineContract } from 'stitchkit';",
      "export { defineContract } from 'stitchkit';",
      "export { z, defineContract as define } from 'stitchkit/contract';",
      "export * from 'stitchkit';",
    ]) {
      const result = await lintPlugin(source);
      expect(result.exitCode).not.toBe(0);
      expect(result.output).toContain('application-bound defineContract');
    }
    for (const source of [
      "export { defineContract } from './contract-factory';",
      "export { createClient } from 'stitchkit/contract';",
      "import { implement } from 'stitchkit';",
      "import { createContractFactory } from 'stitchkit';",
      "export * from 'stitchkit/tools';",
    ])
      expect((await lintPlugin(source)).exitCode).toBe(0);
  }, 120_000);

  test('refuses a contract factory hidden under another name', async () => {
    for (const source of [
      "import { createContractFactory as factory } from 'stitchkit';",
      "import * as stitchkit from 'stitchkit/contract';",
    ]) {
      const result = await lintPlugin(source);
      expect(result.exitCode).not.toBe(0);
      expect(result.output).toContain('Import createContractFactory by its own name');
    }
    const tools = await lintPlugin("import * as tools from 'stitchkit/tools';");
    expect(tools.exitCode).toBe(0);
  }, 120_000);

  test('refuses handwritten renameatx_np FFI wrappers and hardcoded lsregister paths', async () => {
    const lsregisterFramework = 'LaunchServices.framework';
    const hardcodedPath = `/System/Library/Frameworks/CoreServices.framework/Frameworks/${lsregisterFramework}/Support/lsregister`;
    for (const source of [
      "import { dlopen } from 'bun:ffi'; const lib = dlopen('libSystem.B.dylib', { renameatx_np: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' } }); export { lib };",
      "const symbols = { 'renameatx_np': { args: ['ptr'], returns: 'i32' } }; export { symbols };",
    ]) {
      const result = await lintPlugin(source, 'ts');
      expect(result.exitCode).not.toBe(0);
      expect(result.output).toContain('stitchkit/service-host/macos');
    }
    const hardcoded = await lintPlugin(`export const BIN = '${hardcodedPath}';`, 'ts');
    expect(hardcoded.exitCode).not.toBe(0);
    expect(hardcoded.output).toContain(
      'forgetRegistration, forgetBuildTree or registerBundle',
    );

    for (const allowed of [
      "import { LSREGISTER_PATH, forgetRegistration, replaceAppBundle } from 'stitchkit/service-host/macos'; export { LSREGISTER_PATH, forgetRegistration, replaceAppBundle };",
      "export function matchesFake(exe: string): boolean { return exe.endsWith('/lsregister'); }",
    ]) {
      expect((await lintPlugin(allowed, 'ts')).exitCode).toBe(0);
    }
  }, 120_000);

  test('allows raw MCP SDK only inside the adapter boundary the project declares', async () => {
    const source = `
      import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
      import * as McpTypes from '@modelcontextprotocol/sdk/types.js';
      export { McpServer, McpTypes };
    `;
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      apiPathPrefix: null,
    };
    const inside = await lintDeclaredProject({
      source,
      relativePath: 'src/adapters/mcp/server.ts',
      boundaries,
    });
    const outside = await lintDeclaredProject({
      source,
      relativePath: 'src/services/tools.ts',
      boundaries,
    });

    expect(inside.exitCode).toBe(0);
    expect(outside.exitCode).not.toBe(0);
    expect(outside.output).toContain("StitchKit's public tool exports");
  });

  test('keeps MCP v2 server, client and Apps imports in distinct exact boundaries', async () => {
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      mcpClientAdapter: ['test/adapters/mcp'],
      mcpAppsAdapter: ['src/widgets/mcp'],
      apiPathPrefix: null,
    };
    const cases = [
      {
        source:
          "import DefaultServer, { Server } from '@modelcontextprotocol/server/core'; import * as ServerTypes from '@modelcontextprotocol/server/types'; import type { ServerOptions } from '@modelcontextprotocol/server/options';",
        inside: 'src/adapters/mcp/server.ts',
        neighbor: 'src/adapters/mcp-extra/server.ts',
      },
      {
        source:
          "import DefaultClient, { Client } from '@modelcontextprotocol/client'; import * as ClientTypes from '@modelcontextprotocol/client/types'; import type { ClientOptions } from '@modelcontextprotocol/client/options';",
        inside: 'test/adapters/mcp/client.ts',
        neighbor: 'test/adapters/mcp-extra/client.ts',
      },
      {
        source:
          "import DefaultApp, { App } from '@modelcontextprotocol/ext-apps/react'; import * as AppTypes from '@modelcontextprotocol/ext-apps'; import type { AppOptions } from '@modelcontextprotocol/ext-apps/options';",
        inside: 'src/widgets/mcp/app.ts',
        neighbor: 'src/widgets/mcp-extra/app.ts',
      },
    ];
    for (const entry of cases) {
      expect(
        (
          await lintDeclaredProject({
            source: entry.source,
            relativePath: entry.inside,
            boundaries,
          })
        ).exitCode,
      ).toBe(0);
      expect(
        (
          await lintDeclaredProject({
            source: entry.source,
            relativePath: 'src/services/raw.ts',
            boundaries,
          })
        ).exitCode,
      ).not.toBe(0);
      expect(
        (
          await lintDeclaredProject({
            source: entry.source,
            relativePath: entry.neighbor,
            boundaries,
          })
        ).exitCode,
      ).not.toBe(0);
    }
  });

  test('missing MCP v2 boundary fields remain fail-closed', async () => {
    const result = await lintDeclaredProject({
      source: "import { Client } from '@modelcontextprotocol/client';",
      relativePath: 'test/adapters/mcp/client.ts',
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
    });
    expect(result.exitCode).not.toBe(0);
  });

  test('covers every type-only, re-export, side-effect, dynamic and require MCP v2 form', async () => {
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      mcpClientAdapter: ['test/adapters/mcp'],
      mcpAppsAdapter: ['src/widgets/mcp'],
      apiPathPrefix: null,
    };
    const cases = [
      "export * as LegacyTypes from '@modelcontextprotocol/sdk/types';",
      "export type * from '@modelcontextprotocol/sdk/types';",
      "export type * as LegacyTypeNamespace from '@modelcontextprotocol/sdk/types';",
      "import type { Server } from '@modelcontextprotocol/server/types';",
      "import type DefaultServer from '@modelcontextprotocol/server';",
      "import type * as ServerTypes from '@modelcontextprotocol/server/types';",
      "export { Server } from '@modelcontextprotocol/server';",
      "export type { Server } from '@modelcontextprotocol/server/types';",
      "export * from '@modelcontextprotocol/server/types';",
      "export * as ServerTypes from '@modelcontextprotocol/server/types';",
      "export type * from '@modelcontextprotocol/server/types';",
      "export type * as ServerTypeNamespace from '@modelcontextprotocol/server/types';",
      "import '@modelcontextprotocol/server/register';",
      "const server = import('@modelcontextprotocol/server/core');",
      "const server = require('@modelcontextprotocol/server/core');",
      "import type { Client } from '@modelcontextprotocol/client/types';",
      "import type DefaultClient from '@modelcontextprotocol/client';",
      "import type * as ClientTypes from '@modelcontextprotocol/client/types';",
      "export { Client } from '@modelcontextprotocol/client';",
      "export type { Client } from '@modelcontextprotocol/client/types';",
      "export * from '@modelcontextprotocol/client/types';",
      "export * as ClientTypes from '@modelcontextprotocol/client/types';",
      "export type * from '@modelcontextprotocol/client/types';",
      "export type * as ClientTypeNamespace from '@modelcontextprotocol/client/types';",
      "import '@modelcontextprotocol/client/register';",
      "const client = import('@modelcontextprotocol/client');",
      "const client = require('@modelcontextprotocol/client');",
      "import type { App } from '@modelcontextprotocol/ext-apps/react';",
      "import type DefaultApp from '@modelcontextprotocol/ext-apps/react';",
      "import type * as AppTypes from '@modelcontextprotocol/ext-apps';",
      "export { App } from '@modelcontextprotocol/ext-apps';",
      "export type { App } from '@modelcontextprotocol/ext-apps/react';",
      "export * from '@modelcontextprotocol/ext-apps/react';",
      "export * as AppTypes from '@modelcontextprotocol/ext-apps/react';",
      "export type * from '@modelcontextprotocol/ext-apps/react';",
      "export type * as AppTypeNamespace from '@modelcontextprotocol/ext-apps/react';",
      "import '@modelcontextprotocol/ext-apps/register';",
      "const app = import('@modelcontextprotocol/ext-apps/react');",
      "const app = require('@modelcontextprotocol/ext-apps/react');",
    ];
    const files = cases.map((source, index) => ({
      relativePath: `src/services/raw-${index}.ts`,
      source,
    }));
    const result = await lintDeclaredProjectBatch({ files, boundaries });
    expect(result.exitCode).not.toBe(0);
    for (const file of files) {
      expect({
        source: file.source,
        diagnosed: result.diagnosedPaths.has(file.relativePath),
      }).toEqual({ source: file.source, diagnosed: true });
    }
  });

  /**
   * The nine cells nothing asserted.
   *
   * Three boundaries carry four packages: `sdk` and `server` share the adapter
   * directory, `client` and `ext-apps` have their own. Every earlier case lints
   * a file that sits outside all three, so the suite proved that each package is
   * caught *somewhere* and never that the boundaries stay apart. A change that
   * merged them — folding the four package regexes into one alternation is the
   * obvious way to make this rule faster — passes that suite while granting the
   * server adapter the right to import the raw client, and reddening the client
   * adapter for importing the client it was declared for.
   */
  test('a boundary exempts its own package and no other', async () => {
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      mcpClientAdapter: ['test/adapters/mcp'],
      mcpAppsAdapter: ['src/widgets/mcp'],
      apiPathPrefix: null,
    };
    const directories = {
      'src/adapters/mcp': ['sdk', 'server'],
      'test/adapters/mcp': ['client'],
      'src/widgets/mcp': ['ext-apps'],
    };

    const files: Array<{
      directory: string;
      pkg: string;
      exempt: boolean;
      relativePath: string;
      source: string;
    }> = [];
    for (const [directory, exempt] of Object.entries(directories)) {
      for (const pkg of ['sdk', 'server', 'client', 'ext-apps']) {
        files.push({
          directory,
          pkg,
          exempt: exempt.includes(pkg),
          relativePath: `${directory}/subject-${pkg}.ts`,
          source: `import { Thing } from '@modelcontextprotocol/${pkg}/x';`,
        });
      }
    }
    const result = await lintDeclaredProjectBatch({ files, boundaries });
    for (const entry of files) {
      expect({
        directory: entry.directory,
        pkg: entry.pkg,
        diagnosed: result.diagnosedPaths.has(entry.relativePath),
      }).toEqual({
        directory: entry.directory,
        pkg: entry.pkg,
        diagnosed: !entry.exempt,
      });
    }
  }, 120_000);

  /**
   * Every form, on every package, in one file each.
   *
   * Detection used to be asserted unevenly — `sdk` had six of the fifteen forms
   * and the rest had thirteen or fourteen — which is how two alternatives came
   * to be dead without anybody noticing: a looser sibling matched their syntax
   * first, and no test asked whether the alternative itself ever fired. This
   * asks the only question that survives a rewrite of the pattern list: is each
   * syntax caught, for each package.
   */
  test('every declared syntax is caught for every package', async () => {
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      mcpClientAdapter: ['test/adapters/mcp'],
      mcpAppsAdapter: ['src/widgets/mcp'],
      apiPathPrefix: null,
    };
    const form = (pkg: string): string[] => {
      const from = `'@modelcontextprotocol/${pkg}/x'`;
      return [
        `import { Named } from ${from};`,
        `import Default from ${from};`,
        `import * as Namespace from ${from};`,
        `import ${from};`,
        `import type { NamedType } from ${from};`,
        `import type DefaultType from ${from};`,
        `import type * as NamespaceType from ${from};`,
        `export { Reexported } from ${from};`,
        `export type { ReexportedType } from ${from};`,
        `export * from ${from};`,
        `export * as StarNamespace from ${from};`,
        `export type * from ${from};`,
        `export type * as StarTypeNamespace from ${from};`,
        `const dynamic = import(${from});`,
        `const required = require(${from});`,
      ];
    };

    const files: Array<{ pkg: string; relativePath: string; source: string }> = [];
    for (const pkg of ['sdk', 'server', 'client', 'ext-apps']) {
      for (const [index, source] of form(pkg).entries()) {
        files.push({
          pkg,
          relativePath: `src/services/raw-${pkg}-${index}.ts`,
          source,
        });
      }
    }
    const result = await lintDeclaredProjectBatch({ files, boundaries });
    expect(result.exitCode).not.toBe(0);
    for (const entry of files) {
      expect({
        pkg: entry.pkg,
        source: entry.source,
        diagnosed: result.diagnosedPaths.has(entry.relativePath),
      }).toEqual({
        pkg: entry.pkg,
        source: entry.source,
        diagnosed: true,
      });
    }
  }, 300_000);

  /**
   * The one-line bypass, on every package.
   *
   * A GritQL snippet matches an exact arity — measured: `export { $a, $b } from
   * $source` sees a re-export of exactly two names and nothing else — so the
   * rule caught `export { A } from '<package>'` and let
   * `export { A as B, C } from '<package>'` straight through. No enumeration
   * closes that, because the next specifier is always one more than the last
   * shape anybody wrote down. Recognising the specifier instead of the syntax
   * does, and these are the shapes that used to escape.
   */
  test('a re-export cannot smuggle a raw dependency past the ban', async () => {
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      mcpClientAdapter: ['test/adapters/mcp'],
      mcpAppsAdapter: ['src/widgets/mcp'],
      apiPathPrefix: null,
    };
    const escapes = (pkg: string): string[] => {
      const from = `'@modelcontextprotocol/${pkg}/x'`;
      return [
        `export { A as B } from ${from};`,
        `export { A, B } from ${from};`,
        `export { A, B as C, D } from ${from};`,
        `export type { A, B } from ${from};`,
        `export type { A as B } from ${from};`,
        `import Default, { Named } from ${from};`,
      ];
    };

    const files: Array<{ pkg: string; relativePath: string; source: string }> = [];
    for (const pkg of ['sdk', 'server', 'client', 'ext-apps']) {
      for (const [index, source] of escapes(pkg).entries()) {
        files.push({
          pkg,
          relativePath: `src/services/escape-${pkg}-${index}.ts`,
          source,
        });
      }
    }
    const result = await lintDeclaredProjectBatch({ files, boundaries });
    expect(result.exitCode).not.toBe(0);
    for (const entry of files) {
      expect({
        pkg: entry.pkg,
        source: entry.source,
        diagnosed: result.diagnosedPaths.has(entry.relativePath),
      }).toEqual({
        pkg: entry.pkg,
        source: entry.source,
        diagnosed: true,
      });
    }
  }, 300_000);

  /* And the boundary still exempts its own package for those same shapes. */
  test('the boundary keeps its exemption for shapes the plugin never saw', async () => {
    const boundaries = {
      uiPrimitives: [],
      mcpAdapter: ['src/adapters/mcp'],
      mcpClientAdapter: ['test/adapters/mcp'],
      mcpAppsAdapter: ['src/widgets/mcp'],
      apiPathPrefix: null,
    };
    const inside = await lintDeclaredProject({
      source: "export { A as B, C } from '@modelcontextprotocol/sdk/x';",
      relativePath: 'src/adapters/mcp/reexport.ts',
      boundaries,
    });
    const foreign = await lintDeclaredProject({
      source: "export { A as B, C } from '@modelcontextprotocol/client/x';",
      relativePath: 'src/adapters/mcp/reexport.ts',
      boundaries,
    });

    expect(inside.exitCode).toBe(0);
    expect(foreign.exitCode).not.toBe(0);
  }, 120_000);

  test('allows the project factory and public StitchKit entrypoints', async () => {
    const result = await lintPlugin(`
      import { createContractFactory } from 'stitchkit';
      import { listToolNames } from 'stitchkit/tools';

      const { defineContract } = createContractFactory<AppScope>().configure({
        toolExposure: { default: ['HTTP'] },
      });
      const contract = defineContract({ prefix: 'items', scope: 'admin' }, {
        list: {
          method: 'GET',
          path: '/',
          expose: ['HTTP', 'MCP', 'AGENT'],
          input: ListItemsSchema,
        },
      });
    `);

    expect(result.exitCode).toBe(0);
  });

  test('rejects imports after declarations', async () => {
    const result = await lintRule(
      `
      const value = createValue();
      import { createValue } from './value';
    `,
      'style/useImportsFirst',
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('appears after a non-import statement');
  });

  test('allows directives before imports', async () => {
    const result = await lintRule(
      `
      'use client';
      import { createValue } from './value';
      export const value = createValue();
    `,
      'style/useImportsFirst',
      'tsx',
    );

    expect(result.exitCode).toBe(0);
  });

  test('rejects local barrel files', async () => {
    const result = await lintRule(
      `
      export { userService } from './user-service';
    `,
      'performance/noBarrelFile',
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('Avoid barrel files');
  });

  test('rejects namespace imports', async () => {
    const result = await lintRule(
      `
      import * as Domain from './domain';
      export const value = Domain.value;
    `,
      'performance/noNamespaceImport',
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('Avoid namespace imports');
  });

  test('judges a handwritten fetch against the API prefix the project declares', async () => {
    const source = `
      export async function loadData() {
        return fetch('/api/projects', { method: 'GET' });
      }
    `;
    const declared = await lintDeclaredProject({
      source,
      relativePath: 'src/loadData.ts',
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: '/api' },
    });
    /* Another project serves its contract elsewhere; the same call is not its debt. */
    const otherPrefix = await lintDeclaredProject({
      source,
      relativePath: 'src/loadData.ts',
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: '/rpc' },
    });
    /* A project with no contract API does not carry the rule at all. */
    const undeclared = await lintDeclaredProject({
      source,
      relativePath: 'src/loadData.ts',
      boundaries: { uiPrimitives: [], mcpAdapter: [], apiPathPrefix: null },
    });

    expect(declared.exitCode).not.toBe(0);
    expect(declared.output).toContain('typed client');
    expect(otherPrefix.exitCode).toBe(0);
    expect(undeclared.exitCode).toBe(0);
  });
});

/** Only the two fields these assertions are about; the rest is the rule body. */
interface MaterialisedOverride {
  includes: string[];
  linter: {
    rules: {
      style: { noRestrictedImports: { options: { patterns: { group: string[] }[] } } };
    };
  };
}

function overridesOf(
  boundaries: PolicyDeclaration['boundaries'],
): MaterialisedOverride[] {
  const materialised = materialiseRestrictedImports({
    biomeProfile: 'strict',
    deferred: {},
    boundaries,
  });
  const parsed: unknown = JSON.parse(JSON.stringify(materialised));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('overrides' in parsed) ||
    !Array.isArray(parsed.overrides)
  ) {
    throw new Error('materialised configuration carries no overrides');
  }
  return parsed.overrides;
}

function exemptedPackages(override: MaterialisedOverride | undefined): string[] {
  if (!override) throw new Error('no override to read exemptions from');
  const banned = override.linter.rules.style.noRestrictedImports.options.patterns.flatMap(
    (entry) => entry.group.filter((name) => !name.endsWith('/**')),
  );
  return [
    '@modelcontextprotocol/sdk',
    '@modelcontextprotocol/server',
    '@modelcontextprotocol/client',
    '@modelcontextprotocol/ext-apps',
  ].filter((name) => !banned.includes(name));
}

/**
 * A boundary is a statement about a path, and it used to be silently read as a
 * statement about a directory.
 *
 * The declaration accepted any non-empty string and the materialiser wrapped it
 * as a directory, so a value naming a file asked for the entries inside a file
 * — a glob that matches nothing. Every step reported success: materialisation,
 * the policy check, `quality update`, `check`. The project believed it had
 * declared an exemption while the rule banned the import in exactly the file
 * the exemption was written for, and both texts read as true.
 */
describe('a boundary that names a file exempts that file', () => {
  const boundaries: PolicyDeclaration['boundaries'] = {
    uiPrimitives: [],
    mcpAdapter: ['src/adapter.test.ts'],
    mcpClientAdapter: [],
    mcpAppsAdapter: [],
    apiPathPrefix: null,
  };

  test('the declared file may import what its boundary exempts', async () => {
    const result = await lintDeclaredProject({
      source: `import { Thing } from '@modelcontextprotocol/sdk/x';`,
      relativePath: 'src/adapter.test.ts',
      boundaries,
    });

    expect(result.exitCode).toBe(0);
  });

  /* The exemption is the file, not its directory: a sibling stays banned. */
  test('a sibling of the declared file is not exempted with it', async () => {
    const result = await lintDeclaredProject({
      source: `import { Thing } from '@modelcontextprotocol/sdk/x';`,
      relativePath: 'src/sibling.ts',
      boundaries,
    });

    expect(result.exitCode).not.toBe(0);
  });

  /* A directory keeps meaning everything under it, which is what it meant. */
  test('a directory boundary still covers what is under it', async () => {
    const result = await lintDeclaredProject({
      source: `import { Thing } from '@modelcontextprotocol/sdk/x';`,
      relativePath: 'src/adapters/mcp/deep/subject.ts',
      boundaries: { ...boundaries, mcpAdapter: ['src/adapters/mcp'] },
    });

    expect(result.exitCode).toBe(0);
  });
});

/**
 * Two boundaries on one directory used to replace each other in fixed order.
 *
 * Overrides were emitted per boundary, so one directory named twice produced
 * two overrides with identical `includes` — and Biome replaces a rule's options
 * on the later match rather than merging them. The declaration order
 * `mcpAdapter → mcpClientAdapter → mcpAppsAdapter`, which was only an order of
 * enumeration, silently became semantics: the later boundary won and the
 * earlier exemption disappeared. A directory that genuinely needs the server
 * and the client raw package could not be expressed at all.
 */
describe('a directory named by two boundaries keeps both exemptions', () => {
  const shared = 'src/adapters/mcp';
  const boundaries: PolicyDeclaration['boundaries'] = {
    uiPrimitives: [],
    mcpAdapter: [shared],
    mcpClientAdapter: [shared],
    mcpAppsAdapter: [],
    apiPathPrefix: null,
  };

  test('the package exempted by the earlier boundary is still exempt', async () => {
    const result = await lintDeclaredProject({
      source: `import { Server } from '@modelcontextprotocol/server/x';`,
      relativePath: `${shared}/subject.ts`,
      boundaries,
    });

    expect(result.exitCode).toBe(0);
  });

  test('the package exempted by the later boundary is exempt too', async () => {
    const result = await lintDeclaredProject({
      source: `import { Client } from '@modelcontextprotocol/client/x';`,
      relativePath: `${shared}/subject.ts`,
      boundaries,
    });

    expect(result.exitCode).toBe(0);
  });

  /* A package neither boundary named stays banned: this is a union, not an off switch. */
  test('a package neither boundary exempts is still banned there', async () => {
    const result = await lintDeclaredProject({
      source: `import { Widget } from '@modelcontextprotocol/ext-apps/x';`,
      relativePath: `${shared}/subject.ts`,
      boundaries,
    });

    expect(result.exitCode).not.toBe(0);
  });

  /* One path, one override: the collision cannot be reintroduced by construction. */
  test('one declared path produces exactly one override', () => {
    const overrides = overridesOf(boundaries);

    expect(overrides).toHaveLength(1);
    expect(exemptedPackages(overrides[0])).toEqual([
      '@modelcontextprotocol/sdk',
      '@modelcontextprotocol/server',
      '@modelcontextprotocol/client',
    ]);
  });
});

/**
 * The same collision one level down, which the per-boundary shape also had.
 *
 * A broader declared path matches every file a narrower one matches, so both
 * overrides apply and the later replaces the earlier. Emitting broader paths
 * first and giving each override the union of every boundary whose pattern
 * covers it makes the last-applied override the one already holding everything.
 */
describe('a nested boundary inherits what encloses it', () => {
  const boundaries: PolicyDeclaration['boundaries'] = {
    uiPrimitives: [],
    mcpAdapter: ['src'],
    mcpClientAdapter: ['src/client'],
    mcpAppsAdapter: [],
    apiPathPrefix: null,
  };

  test('the enclosing exemption survives inside the nested path', async () => {
    const result = await lintDeclaredProject({
      source: `import { Thing } from '@modelcontextprotocol/sdk/x';`,
      relativePath: 'src/client/subject.ts',
      boundaries,
    });

    expect(result.exitCode).toBe(0);
  });

  test('the nested exemption applies where it was declared', async () => {
    const result = await lintDeclaredProject({
      source: `import { Client } from '@modelcontextprotocol/client/x';`,
      relativePath: 'src/client/subject.ts',
      boundaries,
    });

    expect(result.exitCode).toBe(0);
  });

  /* The nested grant does not leak upwards into the enclosing path. */
  test('the nested exemption does not reach the enclosing path', async () => {
    const result = await lintDeclaredProject({
      source: `import { Client } from '@modelcontextprotocol/client/x';`,
      relativePath: 'src/subject.ts',
      boundaries,
    });

    expect(result.exitCode).not.toBe(0);
  });

  /* Broader first, so the override Biome applies last carries the union. */
  test('the enclosing path is emitted before the nested one', () => {
    const overrides = overridesOf(boundaries);

    expect(overrides.map((override) => override.includes[0])).toEqual([
      '**/src',
      '**/src/client',
    ]);
  });
});

/**
 * A repository's own ban lives beside the bans of this package, not instead of them.
 *
 * Biome replaces a rule's options on the last override that matches a file, so a ban the
 * repository wrote into its own override erased the raw-SDK patterns in the very files it
 * covered, and the policy stayed green. Declared as `restrictedImports`, the ban is
 * materialised into every override together with the others.
 */
describe('a repository ban composes with the bans of this package', () => {
  const boundaries: PolicyDeclaration['boundaries'] = {
    uiPrimitives: [],
    mcpAdapter: ['packages/adapter'],
    apiPathPrefix: null,
    restrictedImports: [
      {
        group: ['**/shared/src/**'],
        message: 'Import the package, not its source',
        except: ['packages/shared'],
      },
    ],
  };
  const sdk = `import { Thing } from '@modelcontextprotocol/sdk/x';`;
  const sibling = `import { value } from '../../../shared/src/value';`;

  test('the repository ban fires where it applies', async () => {
    const result = await lintDeclaredProject({
      source: sibling,
      relativePath: 'packages/web/src/page.ts',
      boundaries,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('Import the package, not its source');
  });

  test('the raw SDK stays banned in the files the repository ban exempts', async () => {
    const result = await lintDeclaredProject({
      source: sdk,
      relativePath: 'packages/shared/src/inside.ts',
      boundaries,
    });
    expect(result.exitCode).not.toBe(0);
  });

  test('the exempted directory may import what the ban names', async () => {
    const result = await lintDeclaredProject({
      source: sibling,
      relativePath: 'packages/shared/src/inside.ts',
      boundaries,
    });
    expect(result.exitCode).toBe(0);
  });

  test('the repository ban stays in force in the adapter directory', async () => {
    const result = await lintDeclaredProject({
      source: sibling,
      relativePath: 'packages/adapter/index.ts',
      boundaries,
    });
    expect(result.exitCode).not.toBe(0);
  });
});
