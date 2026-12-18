import type { SemanticNode, SnapshotDelta, SnapshotOptions, SnapshotResult } from '../protocol/snapshot.js';

/**
 * Formats Full or Incremental Delta Snapshots into a compact, high-signal representation
 * specifically tuned for minimal LLM token consumption and instant spatial comprehension.
 */
export function formatSnapshotText(
  result: Omit<SnapshotResult, 'formatted'>,
  options?: SnapshotOptions
): string {
  const lines: string[] = [];
  const vp = `${result.viewport.width}x${result.viewport.height}`;

  lines.push(
    `[Page] ${result.url} | "${result.title}" | viewport=${vp} | interactive=${result.visibleInteractiveCount} (occluded=${result.occludedCount}) | scan=${result.scanDurationMs}ms`
  );

  if (result.activeModalRef) {
    const modalNode = result.nodes.find((n) => n.ref === result.activeModalRef);
    lines.push(
      `[Modal Active] ${modalNode ? `${modalNode.role} "${modalNode.name}" (${modalNode.ref})` : result.activeModalRef} — background occluded controls filtered`
    );
  }

  if (result.somImagePath) {
    lines.push(`[SoM Visual] ${result.somImagePath}`);
  }
  if (result.screenshotPath) {
    lines.push(`[Screenshot] ${result.screenshotPath}`);
  }

  if (result.uiAnomalies && result.uiAnomalies.length > 0) {
    lines.push(`[UI Anomalies] ${result.uiAnomalies.length} rendering smell(s) detected:`);
    for (const ua of result.uiAnomalies.slice(0, 8)) {
      lines.push(`  ! [${ua.kind}]${ua.ref ? ` (${ua.ref})` : ''} ${ua.detail}`);
    }
  }

  if (options?.find) {
    const query = options.find.toLowerCase();
    const matched = result.nodes.filter(
      (n) =>
        !n.occluded &&
        (n.name.toLowerCase().includes(query) ||
          (n.value && n.value.toLowerCase().includes(query)) ||
          (n.placeholder && n.placeholder.toLowerCase().includes(query)) ||
          (n.errorMessage && n.errorMessage.toLowerCase().includes(query)))
    );
    lines.push(`[Search "${options.find}"] ${matched.length} match(es):`);
    for (const n of matched.slice(0, options.maxNodes ?? 80)) {
      lines.push(formatSingleNode(n, 1));
    }
    return lines.join('\n');
  }

  if (result.mode === 'delta' && result.delta) {
    const d = result.delta;
    if (d.added.length === 0 && d.changed.length === 0 && d.removedRefs.length === 0) {
      lines.push(`[Delta] No semantic UI changes (${d.unchangedCount} nodes unchanged)`);
      return lines.join('\n');
    }

    lines.push(
      `[Delta] +${d.added.length} added, ~${d.changed.length} changed, -${d.removedRefs.length} removed (${d.unchangedCount} unchanged):`
    );
    for (const n of d.added.slice(0, 60)) {
      lines.push(`  + ${formatSingleNode(n, 0).trim()}`);
    }
    for (const c of d.changed.slice(0, 60)) {
      lines.push(`  ~ ${formatSingleNode(c.node, 0).trim()}  (${c.changes.join(', ')})`);
    }
    if (d.removedRefs.length > 0) {
      lines.push(`  - removed: ${d.removedRefs.slice(0, 25).join(', ')}${d.removedRefs.length > 25 ? '...' : ''}`);
    }
    return lines.join('\n');
  }

  // Full or Scoped Snapshot
  let visibleNodes = result.nodes.filter((n) => !n.occluded);
  if (options?.scopeRef) {
    const scopeRoot = result.nodes.find((n) => n.ref === options.scopeRef);
    if (scopeRoot) {
      const allowedRefs = new Set<string>([scopeRoot.ref]);
      for (const n of result.nodes) {
        if (n.parentRef && allowedRefs.has(n.parentRef)) {
          allowedRefs.add(n.ref);
        }
      }
      visibleNodes = visibleNodes.filter((n) => allowedRefs.has(n.ref));
    }
  }

  const maxNodes = options?.maxNodes ?? 250;
  const minDepth = visibleNodes.reduce((acc, n) => Math.min(acc, n.depth), Infinity);
  const baseDepth = Number.isFinite(minDepth) ? minDepth : 0;

  const renderItems =
    options?.noFold || options?.scopeRef
      ? visibleNodes.map((node) => ({ kind: 'node' as const, node }))
      : foldHomogeneousRepeatingBlocks(visibleNodes);

  const sliced = renderItems.slice(0, maxNodes);
  for (const item of sliced) {
    if (item.kind === 'folded') {
      const pad = '  '.repeat(Math.min(6, Math.max(0, item.depth - baseDepth)));
      const noun = item.blockRole === 'row' ? 'rows' : 'items';
      lines.push(
        `${pad}... [${item.foldedCount} homogeneous ${noun} folded (${item.firstRef}..${item.lastRef}); use --find "<keyword>" or --no-fold to inspect]`
      );
    } else {
      const relDepth = Math.min(6, Math.max(0, item.node.depth - baseDepth));
      lines.push(formatSingleNode(item.node, relDepth));
    }
  }

  if (renderItems.length > maxNodes) {
    lines.push(`  ... (${renderItems.length - maxNodes} more items truncated; use --find, --scope, or --interactive)`);
  }

  return lines.join('\n');
}

type RenderItem =
  | { kind: 'node'; node: SemanticNode }
  | { kind: 'folded'; blockRole: 'row' | 'listitem'; depth: number; foldedCount: number; firstRef: string; lastRef: string };

/**
 * Pattern-Aware Table & List/Card Folding:
 * Collapses middle items of large repeating data tables (`role="row"`) AND repeating card/feed lists
 * (`role="listitem"`) with >= 8 data entries into a 1-line summary while preserving header rows,
 * first 3 items, last item, and ALL post-table pagination/footer controls.
 */
function foldHomogeneousRepeatingBlocks(nodes: SemanticNode[]): RenderItem[] {
  const out: RenderItem[] = [];
  let i = 0;

  const collectSubtreeEnd = (startIdx: number): number => {
    const root = nodes[startIdx];
    const subtreeRefs = new Set<string>([root.ref]);
    let end = startIdx + 1;
    while (end < nodes.length) {
      const cand = nodes[end];
      if (cand.depth <= root.depth) break;
      if (cand.parentRef && subtreeRefs.has(cand.parentRef)) {
        subtreeRefs.add(cand.ref);
        end++;
      } else if (cand.depth > root.depth) {
        subtreeRefs.add(cand.ref);
        end++;
      } else {
        break;
      }
    }
    return end;
  };

  while (i < nodes.length) {
    const curr = nodes[i];
    if (curr.role !== 'row' && curr.role !== 'listitem') {
      out.push({ kind: 'node', node: curr });
      i++;
      continue;
    }

    const targetRole = curr.role;
    const blocks: Array<{ start: number; end: number; isHeader: boolean }> = [];
    let cursor = i;
    while (cursor < nodes.length) {
      const cand = nodes[cursor];
      if (cand.role !== targetRole || cand.depth !== curr.depth || cand.parentRef !== curr.parentRef) {
        break;
      }
      const blockEnd = collectSubtreeEnd(cursor);
      let isHeader = false;
      if (targetRole === 'row') {
        for (let k = cursor + 1; k < blockEnd; k++) {
          if (nodes[k].role === 'columnheader') {
            isHeader = true;
            break;
          }
        }
      }
      blocks.push({ start: cursor, end: blockEnd, isHeader });
      cursor = blockEnd;
    }

    const dataBlocks = blocks.filter((b) => !b.isHeader);
    if (dataBlocks.length < 8) {
      for (let k = i; k < cursor; k++) {
        out.push({ kind: 'node', node: nodes[k] });
      }
      i = cursor;
      continue;
    }

    // Emit header blocks
    for (const b of blocks) {
      if (!b.isHeader) break;
      for (let k = b.start; k < b.end; k++) {
        out.push({ kind: 'node', node: nodes[k] });
      }
    }

    // Emit first 3 data entries
    for (let d = 0; d < 3; d++) {
      const b = dataBlocks[d];
      for (let k = b.start; k < b.end; k++) {
        out.push({ kind: 'node', node: nodes[k] });
      }
    }

    // Fold middle entries [3 .. len - 2]
    const firstFoldedBlock = dataBlocks[3];
    const lastFoldedBlock = dataBlocks[dataBlocks.length - 2];
    const foldedCount = dataBlocks.length - 4;
    out.push({
      kind: 'folded',
      blockRole: targetRole,
      depth: curr.depth,
      foldedCount,
      firstRef: nodes[firstFoldedBlock.start].ref,
      lastRef: nodes[lastFoldedBlock.end - 1].ref,
    });

    // Emit last data entry
    const tailBlock = dataBlocks[dataBlocks.length - 1];
    for (let k = tailBlock.start; k < tailBlock.end; k++) {
      out.push({ kind: 'node', node: nodes[k] });
    }

    i = cursor;
  }

  return out;
}

export function formatSingleNode(node: SemanticNode, indentLevel = 0): string {
  const pad = '  '.repeat(indentLevel);
  const parts: string[] = [`${pad}[${node.ref}] ${node.role}`];

  if (node.name) {
    parts.push(`"${node.name.replace(/"/g, '\\"')}"`);
  }
  if (node.value !== undefined && node.value !== '') {
    parts.push(`val="${node.value.slice(0, 80).replace(/"/g, '\\"')}"`);
  } else if (node.placeholder && !node.name.includes(node.placeholder)) {
    parts.push(`placeholder="${node.placeholder.slice(0, 50).replace(/"/g, '\\"')}"`);
  }

  const flags: string[] = [];
  if (node.triggers && node.triggers.length > 0) {
    const hasDbl = node.triggers.includes('dblclick');
    const hasClick = node.triggers.includes('click');
    if (hasDbl && !hasClick) {
      flags.push('dblclick-only');
    } else if (hasDbl && hasClick) {
      flags.push('click/dblclick');
    }
    if (node.triggers.includes('rightclick')) {
      flags.push('rightclick-menu');
    }
    if (node.triggers.includes('hover') && !hasClick && !hasDbl) {
      flags.push('hover-only');
    }
    if (node.triggers.includes('drag')) {
      flags.push('draggable');
    }
  }
  if (node.states.disabled) flags.push('disabled');
  if (node.states.checked === true) flags.push('checked');
  else if (node.states.checked === 'mixed') flags.push('mixed');
  if (node.states.expanded === true) flags.push('expanded');
  else if (node.states.expanded === false) flags.push('collapsed');
  if (node.states.selected) flags.push('selected');
  if (node.states.required) flags.push('required');
  if (node.states.invalid) flags.push('invalid');
  if (node.errorMessage) flags.push(`error="${node.errorMessage.slice(0, 60).replace(/"/g, '\\"')}"`);
  if (node.states.readonly) flags.push('readonly');
  if (node.states.focused) flags.push('focused');
  if (!node.inViewport) flags.push('offscreen');
  if (node.scrollable) {
    flags.push(`scroll=${node.scrollable.scrollTop}/${node.scrollable.scrollHeight - node.scrollable.clientHeight}`);
  }

  if (flags.length > 0) {
    parts.push(`[${flags.join(', ')}]`);
  }

  return parts.join(' ');
}

export function computeSnapshotDelta(
  prevNodes: SemanticNode[],
  currNodes: SemanticNode[]
): SnapshotDelta {
  const prevByRef = new Map<string, SemanticNode>();
  for (const n of prevNodes) {
    if (!n.occluded) prevByRef.set(n.ref, n);
  }

  const added: SemanticNode[] = [];
  const changed: Array<{ node: SemanticNode; changes: string[] }> = [];
  let unchangedCount = 0;

  const currActiveRefs = new Set<string>();
  for (const curr of currNodes) {
    if (curr.occluded) continue;
    currActiveRefs.add(curr.ref);

    const prev = prevByRef.get(curr.ref);
    if (!prev) {
      added.push(curr);
      continue;
    }

    if (prev.signature === curr.signature) {
      unchangedCount++;
      continue;
    }

    const diffs: string[] = [];
    if (prev.role !== curr.role) diffs.push(`role: ${prev.role} -> ${curr.role}`);
    if (prev.name !== curr.name) diffs.push(`name: "${prev.name}" -> "${curr.name}"`);
    if ((prev.value ?? '') !== (curr.value ?? '')) {
      diffs.push(`val: "${prev.value ?? ''}" -> "${curr.value ?? ''}"`);
    }
    if (Boolean(prev.states.disabled) !== Boolean(curr.states.disabled)) {
      diffs.push(curr.states.disabled ? 'became disabled' : 'became enabled');
    }
    if (prev.states.checked !== curr.states.checked) {
      diffs.push(`checked: ${String(curr.states.checked)}`);
    }
    if (prev.states.expanded !== curr.states.expanded) {
      diffs.push(`expanded: ${String(curr.states.expanded)}`);
    }
    if (Boolean(prev.states.invalid) !== Boolean(curr.states.invalid)) {
      diffs.push(curr.states.invalid ? 'marked invalid' : 'valid');
    }
    if ((prev.errorMessage ?? '') !== (curr.errorMessage ?? '')) {
      diffs.push(curr.errorMessage ? `error: "${curr.errorMessage}"` : 'error cleared');
    }
    if (Boolean(prev.states.selected) !== Boolean(curr.states.selected)) {
      diffs.push(curr.states.selected ? 'selected' : 'unselected');
    }
    if (Boolean(prev.states.readonly) !== Boolean(curr.states.readonly)) {
      diffs.push(curr.states.readonly ? 'readonly' : 'editable');
    }
    if (Boolean(prev.states.required) !== Boolean(curr.states.required)) {
      diffs.push(curr.states.required ? 'required' : 'optional');
    }
    if (Boolean(prev.states.focused) !== Boolean(curr.states.focused)) {
      diffs.push(curr.states.focused ? 'focused' : 'blurred');
    }
    const prevTrig = (prev.triggers ?? []).join(',');
    const currTrig = (curr.triggers ?? []).join(',');
    if (prevTrig !== currTrig) {
      diffs.push(`triggers: [${currTrig || 'none'}]`);
    }

    if (diffs.length > 0) {
      changed.push({ node: curr, changes: diffs });
    } else {
      unchangedCount++;
    }
  }

  const removedRefs: string[] = [];
  for (const prevRef of prevByRef.keys()) {
    if (!currActiveRefs.has(prevRef)) {
      removedRefs.push(prevRef);
    }
  }

  return {
    added,
    changed,
    removedRefs,
    unchangedCount,
  };
}
