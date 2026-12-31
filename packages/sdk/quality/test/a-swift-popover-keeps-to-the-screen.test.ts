import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { listRepositoryFiles } from '../src/repository-files.ts';
import { findSwiftFindings } from '../src/swift-policy.ts';
import { readSwiftSource } from '../src/swift-source.ts';
import { evaluateQuality } from '../src/verdict.ts';

const tempRoot = temporaryRoots();

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-swift-popover-');
  await git(root, 'init', '-q');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), text);
  }
  return root;
}

async function findings(lines: readonly string[]) {
  const root = await repository({ 'macos/Panel.swift': `${lines.join('\n')}\n` });
  return findSwiftFindings(root, await listRepositoryFiles(root));
}

const lines = async (source: readonly string[]) =>
  (await findings(source)).map(({ line }) => line);

test('a popover shown by AppKit is refused on one line and on several, and the answer names what to take', async () => {
  const found = await findings([
    'popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)',
    'popover?.show(',
    '  relativeTo: view.bounds,',
    '  of: view, preferredEdge: .maxX)',
    'controller.popover',
    '  .show (/* here */ relativeTo : rect, of: view, preferredEdge: .minY)',
    'extension NSPopover { func open(_ view: NSView) { show(relativeTo: .zero, of: view, preferredEdge: .minY) } }',
    'let place = popover.show(relativeTo:of:preferredEdge:)',
    'label.text = "\\(popover.show(relativeTo: rect, of: view, preferredEdge: .minY))"',
  ]);
  expect(found.map(({ line }) => line)).toEqual([1, 2, 6, 7, 8, 9]);
  expect(found[0]).toMatchObject({
    rule: 'swift-popover-by-hand',
    severity: 'error',
    detail: expect.stringMatching(
      /StitchPopover \{ … \}\.show\(at: .*of stitchkit-macos/,
    ),
  });
});

test('the shared popover, SwiftUI, the share menu and words that are no code pass', async () => {
  expect(
    await lines([
      'StitchPopover { LampCard(lamp: lamp) }.show(at: rect, of: view, edge: .bottom)',
      '.popover(isPresented: $isOpen) { Details() }',
      '// popover.show(relativeTo: rect, of: view, preferredEdge: .minY)',
      '/* outer /* inner */ popover.show(relativeTo: rect, of: view) */',
      'let one = "popover.show(relativeTo: rect)"',
      'let raw = #"a " popover.show(relativeTo: rect) \\(popover.show(relativeTo: a))"#',
      'let many = """',
      '  a "quoted" popover.show(relativeTo: rect)',
      '  """',
      'func show(relativeTo rect: NSRect, of view: NSView) {}',
      'let picker = NSSharingServicePicker(items: [url])',
      'picker.show(relativeTo: rect, of: view, preferredEdge: .minY)',
      'NSSharingServicePicker(items: urls(in: folder)).show(relativeTo: rect, of: view, preferredEdge: .minY)',
    ]),
  ).toEqual([]);
});

test('a reason lets one call be, and one that is empty or explains nothing is refused', async () => {
  const call = 'popover.show(relativeTo: rect, of: view, preferredEdge: .minY)';
  expect(await lines(['// popover-place: the place itself.', call])).toEqual([]);
  expect(
    await lines(['// popover-place: the size is known,', '// so it stays.', call]),
  ).toEqual([]);
  expect(await lines([`${call} // popover-place: the size is known.`])).toEqual([]);
  expect(
    await lines([
      '/* popover-place: the size is known. */',
      'popover',
      '  .show(',
      '    relativeTo: rect)',
    ]),
  ).toEqual([]);
  expect(await lines(['// popover-place:', call])).toEqual([2]);
  expect(await lines(['/* popover-place: */', call])).toEqual([2]);
  expect(await lines(['// popover-place: the first.', call, call])).toEqual([3]);
  expect(await lines([`${call} // popover-place: the size is known.`, call])).toEqual([
    2,
  ]);
  const [idle, ...rest] = await findings(['// popover-place: gone.', 'let a = 1']);
  expect(idle).toMatchObject({
    line: 1,
    detail: expect.stringContaining('explains nothing'),
  });
  expect(rest).toEqual([]);
});

test('Swift is read with every place where it was, and code inside a string stays code', () => {
  const text = 'a("x \\(b("y", c)) z") // c\n/* d\n */ let r = #/ " /# + e';
  const { code, comments } = readSwiftSource(text);
  expect(code).toHaveLength(text.length);
  expect(code).toBe('a("   (b(" ", c))  ")     \n    \n    let r = #/   /# + e');
  expect(comments.map((comment) => comment.text.trim())).toEqual(['c', 'd\n */']);
});

test('a regular expression is no string and no comment, and a division is no regular expression', async () => {
  expect(
    await lines([
      'text.replacing(/^(https?:\\/\\/)?t\\.me\\//, with: ""); popover.show(relativeTo: a, of: b)',
      'text.firstMatch(of: /[^"]+/); popover.show(relativeTo: a, of: b)',
      'let half = width / 2; popover.show(relativeTo: a, of: b); let rest = height / 2',
      'let half = (width)/2; popover.show(relativeTo: a, of: b); let rest = (height)/2',
    ]),
  ).toEqual([1, 2, 3, 4]);
});

test('the check of a repository refuses it, and does not read its dependencies', async () => {
  const root = await repository({
    '.passport.json': JSON.stringify({
      schemaVersion: 1,
      identity: { repositoryId: 'acme/panel', project: 'panel' },
      rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
    }),
    'src/index.ts': 'export {};\n',
    'macos/Panel.swift': 'popover.show(relativeTo: a, of: b, preferredEdge: .minY)\n',
    'node_modules/kit/Panel.swift': 'popover.show(relativeTo: a, of: b)\n',
  });
  const refused = async () =>
    (await evaluateQuality({ root })).blockingFindings.map(
      ({ rule, file, line }) => `${rule} ${file}:${line}`,
    );
  expect(await refused()).toEqual(['swift-popover-by-hand macos/Panel.swift:1']);
});
