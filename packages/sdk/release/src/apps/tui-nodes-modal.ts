import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import type { AppsConsoleModel } from './console-model.ts';
import { renderPanelCard } from './tui-card.ts';
import { clipPlain, formatStyledCell, paint, TUI_ANSI } from './tui-format.ts';

/** Ordered list of node aliases shown in the `N` Nodes & Overlay picker (local first). */
export function orderedPickerNodeAliases(model: AppsConsoleModel): string[] {
  return ['local', ...model.peerAliases];
}

function peerProjectsLabel(
  alias: string,
  projectPeerMap: ReadonlyMap<string, readonly string[]>,
): string {
  const projects: string[] = [];
  for (const [project, nodes] of projectPeerMap) {
    if (nodes.includes(alias)) projects.push(project);
  }
  if (projects.length === 0) return '';
  projects.sort();
  if (projects.length <= 3) return projects.join(', ');
  return `${projects.slice(0, 2).join(', ')}, +${projects.length - 2} more`;
}

/** Render the `N` Nodes & Overlay Picker modal card. */
export function renderNodesModal(input: {
  readonly model: AppsConsoleModel;
  readonly width: number;
  readonly height: number;
}): string[] {
  const { model, width, height } = input;
  const aliases = orderedPickerNodeAliases(model);
  const cursor = Math.min(
    Math.max(0, model.nodesCursor),
    Math.max(0, aliases.length - 1),
  );
  const innerWidth = Math.max(20, width - 4);

  const modeSummary =
    model.nodeMode === 'overlay'
      ? `${paint('Overlay (merged)', TUI_ANSI.boldCyan)} ${paint(`· local + ${model.overlayEnabledPeers.size}/${model.peerAliases.length} peer(s)`, TUI_ANSI.softText)}`
      : `${paint('Single node', TUI_ANSI.boldWhite)} ${paint(`· @ ${model.activeNodeAlias === 'local' ? (model.nodes.get('local')?.nodeId ?? 'local') : model.activeNodeAlias}`, TUI_ANSI.cyan)}`;

  const lines: string[] = [`${paint('Mode:', TUI_ANSI.muted)} ${modeSummary}`, ''];

  for (const [index, alias] of aliases.entries()) {
    const state = model.nodes.get(alias);
    const selected = index === cursor;
    const isLocal = alias === 'local';
    const included = isLocal || model.overlayEnabledPeers.has(alias);
    const isFocused = model.nodeMode === 'single' && model.activeNodeAlias === alias;

    const marker = selected ? paint('› ', TUI_ANSI.boldCyan) : '  ';
    const checkbox = isLocal
      ? paint('[●]', TUI_ANSI.boldGreen)
      : included
        ? paint('[x]', TUI_ANSI.boldCyan)
        : paint('[ ]', TUI_ANSI.muted);

    const displayName = isLocal
      ? `${state?.nodeId ?? 'local'} (local)`
      : state && state.nodeId !== alias
        ? `${alias} (${state.nodeId})`
        : alias;
    const nameCell = formatStyledCell(
      displayName,
      Math.min(28, Math.max(14, Math.floor(innerWidth * 0.3))),
      {
        align: 'left',
        fg: selected ? TUI_ANSI.boldWhite : isFocused ? TUI_ANSI.cyan : TUI_ANSI.softText,
      },
    );

    const status = state?.status ?? 'loading';
    const statusCell = formatStyledCell(
      status === 'ok' ? '● ok' : status === 'unreachable' ? '✖ offline' : '◌ loading',
      10,
      {
        align: 'left',
        fg:
          status === 'ok'
            ? TUI_ANSI.boldGreen
            : status === 'unreachable'
              ? TUI_ANSI.boldRed
              : TUI_ANSI.cyan,
      },
    );

    const countText =
      status === 'ok' && state?.snapshot
        ? `${state.snapshot.rows.length} procs`
        : status === 'unreachable'
          ? sanitizeTerminalText(state?.detail ?? 'unreachable')
          : 'polling…';
    const countCell = formatStyledCell(countText, 12, {
      align: 'right',
      fg: status === 'unreachable' ? TUI_ANSI.red : TUI_ANSI.dimText,
    });

    const projects = isLocal ? '' : peerProjectsLabel(alias, model.projectPeerMap);
    const suffix = projects
      ? `  ${paint(clipPlain(projects, Math.max(8, innerWidth - 58)), TUI_ANSI.muted)}`
      : isFocused
        ? `  ${paint('← active', TUI_ANSI.cyan)}`
        : '';

    lines.push(`${marker}${checkbox} ${nameCell} ${statusCell} ${countCell}${suffix}`);
  }

  if (model.peerAliases.length === 0) {
    lines.push('');
    lines.push(
      paint(
        'No remote peer nodes discovered under deployments/*/*.json or ~/.config/stitchdevkit/apps-console.json.',
        TUI_ANSI.muted,
      ),
    );
  }

  lines.push('');
  lines.push(
    paint(
      'Space toggle overlay · Enter focus single node · m toggle overlay · d save as default · Esc close',
      TUI_ANSI.dimText,
    ),
  );

  return renderPanelCard({
    title: 'NODES & OVERLAY',
    width,
    height,
    borderTone: TUI_ANSI.borderFocus,
    lines,
    footer:
      '↑↓ move · space toggle · enter focus · m overlay · d save default · esc close',
  });
}
