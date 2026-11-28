import { describe, expect, test } from 'bun:test';
import { NSWORKSPACE_JXA } from '../src/runtime/driver/darwin-app.ts';

/*
 * A Linux gate has no `osascript`, so the bridge cannot be executed where this
 * suite runs — and a test that skips on Linux reports green on the only machine
 * that ever runs it before a release. Both errors this exists for are mechanical
 * properties of the source, and a property of the source can be read anywhere.
 *
 * They are total rules rather than a curated list, which is what makes them worth
 * having: EVERY PyObjC-style selector is wrong in JXA, and EVERY zero-argument
 * call on an Objective-C object is wrong in JXA. A check that enumerated the two
 * known lines would pass over the third line of the same kind, which is exactly
 * what happened — one convention, two places, found one at a time by a person
 * pressing buttons on a Mac.
 */

/** Identifiers of the shape `openApplicationAtURL_configuration_completionHandler`. */
const PYOBJC_SELECTOR = /\.([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z][A-Za-z0-9]*)+)\s*\(/g;

/**
 * Zero-argument calls, minus the JavaScript ones.
 *
 * `Date.now()` is JavaScript and correct. Everything reached through `$` or
 * through an Objective-C object is a selector, and a selector with no arguments
 * is a property read whose evaluation performs the method — so the parentheses
 * mean "do it, then call the result", and the result is not a function.
 */
const EMPTY_CALL = /\.([A-Za-z][A-Za-z0-9]*)\(\)/g;
const JS_ZERO_ARGUMENT_CALLS = new Set(['now']);

function matches(source: string, pattern: RegExp): string[] {
  return [...source.matchAll(pattern)].map((match) => match[1] ?? '');
}

describe('the JXA bridge speaks JXA', () => {
  test('no selector is written in the PyObjC dialect', () => {
    const offenders = matches(NSWORKSPACE_JXA, PYOBJC_SELECTOR);
    /*
     * Named in the failure, because the fix is mechanical once the name is known:
     * join the parts in camelCase and drop the underscores.
     */
    expect(offenders).toEqual([]);
  });

  test('no zero-argument selector is called with parentheses', () => {
    const offenders = matches(NSWORKSPACE_JXA, EMPTY_CALL).filter(
      (name) => !JS_ZERO_ARGUMENT_CALLS.has(name),
    );
    expect(offenders).toEqual([]);
  });

  /*
   * The positive control. Two empty lists are equal and prove nothing, and these
   * two patterns are the whole content of the checks above: if they stopped
   * matching, both tests would pass over a bridge written entirely in the wrong
   * dialect. So they are run against the exact two lines that shipped.
   */
  test('the patterns catch the two lines that shipped', () => {
    const asShipped = `
      $.NSWorkspace.sharedWorkspace.openApplicationAtURL_configuration_completionHandler(url,config,cb);
      if (!selected.terminate()) return 'refused';
      var at = Date.now();
    `;
    expect(matches(asShipped, PYOBJC_SELECTOR)).toEqual([
      'openApplicationAtURL_configuration_completionHandler',
    ]);
    expect(
      matches(asShipped, EMPTY_CALL).filter((name) => !JS_ZERO_ARGUMENT_CALLS.has(name)),
    ).toEqual(['terminate']);
  });

  /*
   * And the rule that makes the second error more than a typo: an effect that has
   * already gone out is never reported as `failed`. The quit request is read once
   * into a variable — one read, one termination — and everything after it answers
   * `unknown` at worst, because "I do not know whether it finished" and "nothing
   * happened" are different answers and the reader acts differently on each.
   */
  test('nothing after the quit request can answer failed', () => {
    const stop = NSWORKSPACE_JXA.slice(NSWORKSPACE_JXA.indexOf("op==='stop'"));
    /*
     * Bounded to the stop branch: the refusal read BEFORE anything happened is the
     * one legitimate `failed`, and the paths after the branch belong to other
     * operations. What lies between is where an effect is already out.
     */
    const branch = stop.slice(
      0,
      stop.indexOf(
        "return JSON.stringify({status:'failed',reason:'unsupported-operation'",
      ),
    );
    expect(branch).toContain('var requested=selected.terminate;');
    const afterRequest = branch.slice(branch.indexOf("reason:'native-quit-refused'}"));
    expect(afterRequest).not.toContain("status:'failed'");
    expect(afterRequest).toContain("status:'unknown'");
    /* And every escape from the wait is caught inside the branch, not outside it. */
    expect(afterRequest).toContain('catch (waitError)');
  });
});
