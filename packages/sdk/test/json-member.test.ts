import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { setJsonMember } from '../src/json-member.ts';

/** A consumer's package.json as its own formatter leaves it: arrays inline. */
const PACKAGE = `{
  "name": "consumer",
  "private": true,
  "workspaces": ["packages/*"],
  "scripts": {
    "check": "tsc --noEmit"
  },
  "devDependencies": {
    "stitchdevkit": "file:vendor/stitchdevkit/stitchdevkit-0.39.0.tgz"
  }
}
`;

/* Parsed through the contract rather than asserted: this package bans `as`. */
const JsonObject = z.record(z.string(), z.unknown());

function parsed(text: string): Record<string, unknown> {
  return JsonObject.parse(JSON.parse(text));
}

/**
 * The updater used to write the whole document back through `JSON.stringify`.
 *
 * That is correct JSON and a wholesale reformat: `"workspaces": ["packages/*"]`
 * came back as three lines, the consumer's own formatter — shipped by this same
 * suite — rejected the file, and the first thing a project did after a
 * successful upgrade was fix the formatting of a tool that had just told it
 * everything was fine.
 */
describe('one member changes and the rest of the file does not', () => {
  test('a replaced dependency leaves the inline array inline', () => {
    const next = setJsonMember(
      PACKAGE,
      'devDependencies',
      'stitchdevkit',
      'file:vendor/stitchdevkit/stitchdevkit-0.40.0.tgz',
      {
        ...parsed(PACKAGE),
        devDependencies: {
          stitchdevkit: 'file:vendor/stitchdevkit/stitchdevkit-0.40.0.tgz',
        },
      },
    );

    expect(next).toContain('"workspaces": ["packages/*"]');
    expect(next).toContain('stitchdevkit-0.40.0.tgz');
    expect(next).not.toContain('0.39.0');
  });

  /* Every byte outside the one value is the same byte it was. */
  test('nothing but the value changes', () => {
    const next =
      setJsonMember(PACKAGE, 'devDependencies', 'stitchdevkit', 'file:next.tgz', {
        ...parsed(PACKAGE),
        devDependencies: { stitchdevkit: 'file:next.tgz' },
      }) ?? '';

    expect(next.replace('"file:next.tgz"', '"OLD"')).toBe(
      PACKAGE.replace('"file:vendor/stitchdevkit/stitchdevkit-0.39.0.tgz"', '"OLD"'),
    );
  });

  test('a script the file does not have is added in the file own layout', () => {
    const expected = {
      ...parsed(PACKAGE),
      scripts: { check: 'tsc --noEmit', 'release:prepare': 'bun run prepare' },
    };

    const next = setJsonMember(
      PACKAGE,
      'scripts',
      'release:prepare',
      'bun run prepare',
      expected,
    );

    expect(next).toContain('    "check": "tsc --noEmit",\n    "release:prepare"');
    expect(parsed(next ?? '')).toEqual(expected);
    expect(next).toContain('"workspaces": ["packages/*"]');
  });

  /**
   * Declining is the safety. The splice cannot produce a document other than
   * the one asked for — it either produces exactly that or hands the caller
   * back nothing, and the caller re-serialises, which is correct and merely
   * unlovely.
   */
  test('a section that is not there is declined rather than invented', () => {
    expect(setJsonMember(PACKAGE, 'peerDependencies', 'x', 'y', {})).toBeNull();
  });

  test('a result that would not parse back to the intent is declined', () => {
    expect(
      setJsonMember(PACKAGE, 'scripts', 'check', 'bun test', { wrong: true }),
    ).toBeNull();
  });

  test('an empty section has no layout to copy and is declined', () => {
    const empty = '{\n  "scripts": {}\n}\n';
    expect(
      setJsonMember(empty, 'scripts', 'check', 'x', { scripts: { check: 'x' } }),
    ).toBeNull();
  });

  /* A brace or a quote inside a value is text, and the scanner reads it as text. */
  test('a value carrying JSON punctuation survives', () => {
    const tricky =
      '{\n  "scripts": {\n    "a": "echo {\\"x\\": 1},",\n    "b": "true"\n  }\n}\n';
    const expected = { scripts: { a: 'echo {"x": 1},', b: 'false' } };

    const next = setJsonMember(tricky, 'scripts', 'b', 'false', expected);

    expect(parsed(next ?? '')).toEqual(expected);
    expect(next).toContain('"a": "echo {\\"x\\": 1},"');
  });

  /* A key of the same name nested deeper is not the member being set. */
  test('a nested key of the same name is not mistaken for the member', () => {
    const nested =
      '{\n  "scripts": {\n    "a": "x"\n  },\n  "other": {\n    "scripts": {\n      "a": "y"\n    }\n  }\n}\n';
    const expected = { scripts: { a: 'z' }, other: { scripts: { a: 'y' } } };

    const next = setJsonMember(nested, 'scripts', 'a', 'z', expected);

    expect(parsed(next ?? '')).toEqual(expected);
    expect(next).toContain('"a": "y"');
  });

  test('a string value matching the section name before the real section is skipped', () => {
    const collidingSection = `{
  "name": "consumer",
  "description": "devDependencies",
  "version": "1.0.0",
  "keywords": ["alpha", "beta"],
  "devDependencies": {
    "stitchdevkit": "0.296.0"
  }
}
`;
    const expected = {
      ...parsed(collidingSection),
      devDependencies: { stitchdevkit: '0.297.0' },
    };

    const next = setJsonMember(
      collidingSection,
      'devDependencies',
      'stitchdevkit',
      '0.297.0',
      expected,
    );

    expect(next).toBe(collidingSection.replace('"0.296.0"', '"0.297.0"'));
    expect(next).toContain('"keywords": ["alpha", "beta"]');
    expect(next?.match(/"devDependencies"\s*:/gu)?.length).toBe(1);
  });

  test('a string value matching the dependency key inside the section is skipped', () => {
    const collidingValue = `{
  "name": "consumer",
  "keywords": ["alpha", "beta"],
  "devDependencies": {
    "alias": "stitchdevkit",
    "other": "1.0.0",
    "stitchdevkit": "0.296.0"
  }
}
`;
    const expected = {
      ...parsed(collidingValue),
      devDependencies: {
        alias: 'stitchdevkit',
        other: '1.0.0',
        stitchdevkit: '0.297.0',
      },
    };

    const next = setJsonMember(
      collidingValue,
      'devDependencies',
      'stitchdevkit',
      '0.297.0',
      expected,
    );

    expect(next).toBe(collidingValue.replace('"0.296.0"', '"0.297.0"'));
    expect(next).toContain('"keywords": ["alpha", "beta"]');
    expect(next).toContain('"alias": "stitchdevkit"');
  });

  test('CRLF manifests keep consistent CRLF line endings on value replacement and member insertion', () => {
    const crlfReplace = [
      '{',
      '  "name": "consumer",',
      '  "keywords": ["alpha", "beta"],',
      '  "devDependencies": {',
      '    "stitchdevkit": "0.296.0"',
      '  }',
      '}',
      '',
    ].join('\r\n');
    const replaced = setJsonMember(
      crlfReplace,
      'devDependencies',
      'stitchdevkit',
      '0.297.0',
      {
        ...parsed(crlfReplace),
        devDependencies: { stitchdevkit: '0.297.0' },
      },
    );
    expect(replaced).toBe(crlfReplace.replace('"0.296.0"', '"0.297.0"'));
    expect(replaced?.replaceAll('\r\n', '')).not.toContain('\n');

    const crlfInsert = [
      '{',
      '  "name": "consumer",',
      '  "keywords": ["alpha", "beta"],',
      '  "devDependencies": {',
      '    "typescript": "5.9.3"',
      '  }',
      '}',
      '',
    ].join('\r\n');
    const inserted = setJsonMember(
      crlfInsert,
      'devDependencies',
      'stitchdevkit',
      '0.297.0',
      {
        ...parsed(crlfInsert),
        devDependencies: { typescript: '5.9.3', stitchdevkit: '0.297.0' },
      },
    );
    expect(inserted).not.toBeNull();
    expect(inserted).toContain('"keywords": ["alpha", "beta"]');
    expect(inserted).toContain('"stitchdevkit": "0.297.0"');
    expect(inserted?.replaceAll('\r\n', '')).not.toContain('\n');
  });
});
