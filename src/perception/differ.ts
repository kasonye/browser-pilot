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

  if (options?.find) {
    const query = options.find.toLowerCase();
    const matched = result.nodes.filter(
      (n) =>
        !n.occluded &&
        (n.name.toLowerCase().includes(query) ||
          (n.value && n.value.toLowerCase().includes(query)) ||
          (n.placeholder && n.placeholder.toLowerCase().includes(query)))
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
  const sliced = visibleNodes.slice(0, maxNodes);
  const minDepth = sliced.reduce((acc, n) => Math.min(acc, n.depth), Infinity);
  const baseDepth = Number.isFinite(minDepth) ? minDepth : 0;

  for (const node of sliced) {
    const relDepth = Math.min(6, Math.max(0, node.depth - baseDepth));
    lines.push(formatSingleNode(node, relDepth));
  }

  if (visibleNodes.length > maxNodes) {
    lines.push(`  ... (${visibleNodes.length - maxNodes} more nodes truncated; use --find or --scope)`);
  }

  return lines.join('\n');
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
  if (node.states.disabled) flags.push('disabled');
  if (node.states.checked === true) flags.push('checked');
  else if (node.states.checked === 'mixed') flags.push('mixed');
  if (node.states.expanded === true) flags.push('expanded');
  else if (node.states.expanded === false) flags.push('collapsed');
  if (node.states.selected) flags.push('selected');
  if (node.states.required) flags.push('required');
  if (node.states.invalid) flags.push('invalid');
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
    if (Boolean(prev.states.selected) !== Boolean(curr.states.selected)) {
      diffs.push(curr.states.selected ? 'selected' : 'unselected');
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
