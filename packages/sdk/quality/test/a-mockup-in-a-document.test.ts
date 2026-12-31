import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  checkDocumentBlocks,
  exportDocumentBlockJsonSchemas,
  MOCKUP_MAX_CHARACTERS,
  MockupSchema,
  readDocumentBlock,
} from 'stitchdevkit/quality/document-blocks';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../../release/src/devkit-cli.ts');

const PIXEL = 'data:image/png;base64,iVBORw0KGgo=';
const SIDEBAR = `<!-- the list on the left -->
<style>
  /* url(https://example.com/said-in-a-comment.png) */
  @media (width < 600px) { .side { display: none } }
  .side > .row:hover::after { content: "see https://example.com <b>"; }
  .mark { background: url(${PIXEL}); mask: url("#round") }
</style>
<div class="side" style="width: 280px; background: var(--ground, #101418)">
  <details open name=people>
    <summary>Workers &amp; helpers, 2 < 3</summary>
    <ul><li>First<li class='row'>Second</ul>
  </details>
  <a href="#details">More</a> <input type="checkbox" checked disabled><br>
  <img alt="A picture > words" data-picture="harbour" src="${PIXEL}">
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><title>Dot</title>
    <defs><linearGradient id="glow"/></defs><circle r="4" fill="url(#glow)"/><use href="#glow"/></svg>
  <table><tr><td>1<td>2</table>
  <textarea><script> is only a word here</textarea>
</div>
`;

/** What the author is told of a refused mockup. */
function refused(html: string): string {
  const verdict = readDocumentBlock('mockup', html);
  return verdict.ok ? 'accepted' : verdict.reason;
}
const inStyle = (css: string) => refused(`<style>${css}</style><p>x`);

describe('a mockup in a document', () => {
  test('is a piece of HTML with its own style, and comes back as it was written', () => {
    expect(readDocumentBlock('mockup', SIDEBAR)).toEqual({
      ok: true,
      lang: 'mockup',
      data: SIDEBAR,
    });
    expect(MockupSchema.parse(SIDEBAR)).toBe(SIDEBAR);
    expect(checkDocumentBlocks(`\`\`\`mockup\n${SIDEBAR}\`\`\`\n`)).toEqual([]);
  });

  test('has no element that runs, loads, sends or holds another page', () => {
    for (const name of [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'link',
      'meta',
      'base',
    ])
      for (const html of [
        `<p>a</p>\n<${name}></${name}>`,
        `<p>a</p>\n<${name.toUpperCase()} x="1"></${name}>`,
      ])
        expect(refused(html)).toMatch(
          new RegExp(`^cannot be drawn: line 2: <${name}> — `),
        );
    expect(refused('<svg><script>1</script></svg>')).toContain(
      '<script> — a mockup runs no scripts',
    );
    expect(refused('<noframes><p></noframes>')).toContain('<noframes> — ');
  });

  test('has no handler, however it is written', () => {
    for (const html of [
      '<img src="#" onerror="go()">',
      '<div ONCLICK=go()></div>',
      '<svg/onload=go()>',
      '<p title="a>b" onclick>x',
      '<svg><a><set attributeName="href" to="#x"/></a></svg>',
    ])
      expect(refused(html)).toMatch(
        /(?:on(?:error|click|load)|attributename) of <\w+> — (?:a mockup runs no scripts|an address)/,
      );
    expect(refused('<p title="onclick=go()" data-on="1">x')).toBe('accepted');
  });

  test('has no address that leads out or runs', () => {
    for (const address of [
      'https://example.com/a.png',
      '//example.com/a.png',
      '/a.png',
      'a.png',
      'file:///etc/hosts',
      'data:text/html,<p>',
      '&#104;ttps://example.com',
      '',
    ])
      expect(refused(`<img src="${address}">`)).toContain('src of <img> "');
    for (const address of [
      'javascript:go()',
      ' JaVa\nScript:go()',
      'java&Tab;script:go()',
      'javascript&colon;go()',
      '&#x6a;avascript:go()',
    ])
      expect(refused(`<a href="${address}">x</a>`)).toContain('a mockup runs no scripts');
    expect(refused('<a href="mailto:a@example.com">x</a>')).toContain('leads nowhere');
    expect(refused(`<a href="${PIXEL}">x</a>`)).toContain('leads nowhere');
    for (const html of [
      '<video poster="//example.com/a.png"></video>',
      '<button formaction="https://example.com">x</button>',
      '<svg><use xlink:href="https://example.com/a.svg#b"/></svg>',
      '<table background="https://example.com/a.png"></table>',
    ])
      expect(refused(html)).toContain('a mockup loads nothing');
    expect(refused(`<img srcset="${PIXEL} 2x">`)).toContain('srcset of <img>');
  });

  test('has no address in its style, whatever way it is written', () => {
    for (const css of [
      'p { background: url(https://example.com/a.png) }',
      'p { background: url( "//example.com/a.png" ) }',
      "p { background: URL('a.png') }",
      'p { background: \\75 rl(https://example.com/a.png) }',
      'p { background: u\\72l("https://example.com/a.png") }',
      'p { background: image-set("https://example.com/a.png" 1x) }',
      'p { background: url(#a), url(https://example.com/a.png) }',
      '@font-face { font-family: a; src: url(data:font/woff2;base64,AA) }',
      'p { content: "/*"; background: url(https://example.com/a.png) }',
    ])
      expect(inStyle(css)).toContain('address in a style "');
    for (const css of ['@import "a.css";', '@IMPORT url(a.css);', '@\\69mport "a.css";'])
      expect(inStyle(css)).toContain('@import — a mockup loads nothing');
    expect(
      inStyle('p { --a: "//example.com"; background: image-set(var(--a) 1x) }'),
    ).toContain('var() — ');
    expect(inStyle('p { width: calc((1px + var(--a)) * 2); color: rgb(1 2 3) }')).toBe(
      'accepted',
    );

    for (const html of [
      '<p style="background: url(https://example.com/a.png)">x',
      '<p style="background: url&lpar;https://example.com/a.png)">x',
      "<p style='background: url(&quot;https://example.com/a.png&quot;)'>x",
      '<svg><rect fill="url(https://example.com/a.svg#b)"/></svg>',
    ])
      expect(refused(html)).toMatch(
        /(?:style|fill) of <\w+>: address in a style "https:/,
      );
    /* In a drawing the words of a style are read as HTML first. */
    expect(refused('<svg><style>&#64;import "a.css";</style></svg>')).toContain(
      '@import',
    );
    expect(refused('<svg><style><img onerror="go()"></style></svg>')).toContain(
      'holds a tag',
    );
  });

  test('has no height counted from the window, for its place grows with it', () => {
    for (const css of [
      'p { height: 100vh }',
      'p { min-height: calc(100DVH - 10px) }',
      'p { width: 50vmin }',
      'p { --tall: .5svh }',
      'p { height: 1e2lvb }',
      'p { height: 100\\76 h }',
    ])
      expect(inStyle(css)).toMatch(/line 1: \S+ — .*give the height in px$/);
    expect(refused('<p style="height:80vh">x')).toContain('style of <p>: 80vh — ');
    expect(refused('<svg height="100vh"></svg>')).toContain('height of <svg>: 100vh — ');
    expect(
      inStyle(
        '#a1 .b2vh, #\\31 00vh { width: 50vw; height: 40px; color: #100; content: "100vh" } /* 9vh */',
      ),
    ).toBe('accepted');
    expect(refused('<img height="40" width="50%" alt="100vh">')).toBe('accepted');
  });

  test('ends where its block ends, so the page around it stays whole', () => {
    expect(refused('<div>\n<b>x</div>')).toContain('line 2: <b> is not closed');
    expect(refused('<div>\n<div>x</div>')).toContain('line 1: <div> is not closed');
    expect(refused('<div>x</div>\n</div>')).toContain('line 2: </div> closes nothing');
    expect(refused('<div/>x')).toContain('<div> is not closed');
    expect(refused('<p>x\n<!-- to do')).toContain('line 2: a comment does not end');
    expect(refused('<style>p { color: red }')).toContain('<style> does not end');
    for (const html of ['<p>x\n<b', '<p>x\n<b title="a>b</b>'])
      expect(refused(html)).toContain('line 2: the tag <b does not end');
  });

  test('says how long it may be, and is a drawing at all', () => {
    const long = (length: number) => `<p>${'x'.repeat(length - 3)}`;
    expect(refused(long(MOCKUP_MAX_CHARACTERS))).toBe('accepted');
    expect(refused(long(MOCKUP_MAX_CHARACTERS + 1))).toBe(
      `cannot be drawn: ${MOCKUP_MAX_CHARACTERS + 1} characters: a mockup holds at most ${MOCKUP_MAX_CHARACTERS}`,
    );
    for (const nothing of [
      '',
      'a window with two buttons',
      '{"html": "x"}',
      '<style>p{}</style>',
    ])
      expect(refused(nothing)).toContain('nothing to draw: a mockup is a piece of HTML');
  });

  test('names what is wrong line by line, and counts the rest', () => {
    const reason = refused(`<p>x</p>\n${'<link>\n'.repeat(7)}`);
    expect(reason).toStartWith('cannot be drawn: line 2: <link> — ');
    expect(reason).toContain('; line 6: <link> — ');
    expect(reason).toEndWith('; and 2 more');
  });

  test('is told apart from JSON in the schemas other programs read', () => {
    expect(exportDocumentBlockJsonSchemas().mockup).toMatchObject({
      type: 'string',
      contentMediaType: 'text/html',
      maxLength: MOCKUP_MAX_CHARACTERS,
    });
  });

  test('is checked by devkit doc check, in the line where the block stands', async () => {
    const root = await tempRoot('devkit-mockup-');
    const check = async (name: string, html: string) => {
      await writeFile(
        path.join(root, name),
        `# A window\n\n\`\`\`mockup\n${html}\n\`\`\`\n`,
      );
      return runProcess([process.execPath, CLI, 'doc', 'check', name], root);
    };
    const [good, bad] = await Promise.all([
      check('good.md', SIDEBAR),
      check('bad.md', '<p>x</p>\n<script>go()</script>'),
    ]);
    expect([good.exitCode, good.stderr]).toEqual([0, '']);
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout + bad.stderr).toMatch(
      /bad\.md:3 mockup — cannot be drawn: line 2: <script> — a mockup runs no scripts/,
    );
  });
});
