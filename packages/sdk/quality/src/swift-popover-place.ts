import type { SwiftSource } from './swift-source.ts';

/** `show(relativeTo:` of AppKit, called or taken as a function; a declaration of one's own is neither. */
const SHOW = /(?<!\bfunc\s+)\bshow\s*\(\s*relativeTo\s*:/g;
const RECEIVER = /(\w+)\s*[?!]?\s*\.\s*$/;
const SHARE_MENU = 'NSSharingServicePicker';
const MADE_SHARE_MENU = new RegExp(
  `\\b${SHARE_MENU}\\s*\\((?:[^()]|\\([^()]*\\))*\\)\\s*\\.\\s*$`,
);

/** The share menu of the system is shown by a method of the same name, and it places itself. */
function isShareMenu(code: string, start: number): boolean {
  const before = code.slice(0, start);
  if (MADE_SHARE_MENU.test(before)) return true;
  const receiver = RECEIVER.exec(before)?.[1];
  return (
    receiver !== undefined &&
    new RegExp(`\\b${receiver}\\s*(?::\\s*|=\\s*)${SHARE_MENU}\\b`).test(code)
  );
}

/**
 * An `NSPopover` shown by AppKit itself. It takes its place once, before SwiftUI has said how large
 * the content is, so a popover near an edge grows out of the screen.
 */
export function popoversPlacedByHand({ code }: SwiftSource): [number, number][] {
  return [...code.matchAll(SHOW)]
    .filter(({ index }) => !isShareMenu(code, index))
    .map(({ 0: call, index }) => [index, index + call.length]);
}
