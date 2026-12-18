import type { RawProbedNode, RawUiAnomaly } from './types.js';

/**
 * Zero-LLM-Token UI Smell & Rendering Hygiene Scanner (< 1ms):
 * Merges single-pass walk() discoveries (broken <img>, duplicate IDs, truncated labels)
 * with template dirty-value inspection, page-level horizontal overflow, and colliding buttons.
 */
export function detectUiAnomalies(
  nodes: RawProbedNode[],
  vw: number,
  activeModalBpId: number | undefined,
  singlePassFindings: RawUiAnomaly[]
): RawUiAnomaly[] {
  const anomalies: RawUiAnomaly[] = [...singlePassFindings.slice(0, 10)];
  const dirtyRegex = /(?:^|[\s:：=,(])(\[object Object\]|Invalid Date|undefined|NaN)(?:$|[\s,.)!])/;

  for (const n of nodes) {
    if (n.occluded || n.tag === 'code' || n.tag === 'pre' || n.tag === 'script') continue;
    const sample = n.name || '';
    const m = dirtyRegex.exec(sample);
    if (m && anomalies.length < 12) {
      anomalies.push({
        kind: 'dirty_template_text',
        detail: `Visible dirty value "${m[1]}" in <${n.tag}> "${sample.slice(0, 60)}"`,
        bpId: n.bpId,
      });
    }
  }

  // Check unintended page-level horizontal scrollbar leak
  const docEl = document.documentElement;
  if (docEl && document.body && docEl.scrollWidth > vw + 20) {
    const docOx = getComputedStyle(docEl).overflowX;
    const bodyOx = getComputedStyle(document.body).overflowX;
    if (docOx !== 'hidden' && bodyOx !== 'hidden' && docOx !== 'clip' && bodyOx !== 'clip') {
      anomalies.push({
        kind: 'horizontal_overflow',
        detail: `Unintended page horizontal overflow: scrollWidth=${docEl.scrollWidth}px > viewport=${vw}px`,
      });
    }
  }

  // Check overlapping sibling/nearby interactive buttons
  const candidateButtons = nodes.filter(
    (n) =>
      n.interactive &&
      n.inferredRole === 'button' &&
      n.rect.width >= 16 &&
      n.rect.height >= 16 &&
      (n.inViewport || activeModalBpId === undefined)
  );
  for (let i = 0; i < candidateButtons.length && i < 60 && anomalies.length < 18; i++) {
    const a = candidateButtons[i];
    const areaA = a.rect.width * a.rect.height;
    for (let j = i + 1; j < candidateButtons.length && j < 60; j++) {
      const b = candidateButtons[j];
      if (a.parentBpId === b.bpId || b.parentBpId === a.bpId) continue;
      // Skip if occluded by an unrelated modal/backdrop rather than colliding directly with each other
      const directButtonCollision =
        (!a.occluded && !b.occluded) ||
        a.occludedByBpId === b.bpId ||
        b.occludedByBpId === a.bpId;
      if (!directButtonCollision) continue;

      const ix = Math.max(
        0,
        Math.min(a.rect.x + a.rect.width, b.rect.x + b.rect.width) - Math.max(a.rect.x, b.rect.x)
      );
      const iy = Math.max(
        0,
        Math.min(a.rect.y + a.rect.height, b.rect.y + b.rect.height) - Math.max(a.rect.y, b.rect.y)
      );
      if (ix > 0 && iy > 0) {
        const interArea = ix * iy;
        const minArea = Math.min(areaA, b.rect.width * b.rect.height);
        if (interArea > minArea * 0.45) {
          anomalies.push({
            kind: 'button_overlap',
            detail: `Overlapping buttons (${Math.round((interArea / minArea) * 100)}% collision): "${a.name.slice(0, 25)}" & "${b.name.slice(0, 25)}"`,
            bpId: a.bpId,
          });
          break;
        }
      }
    }
  }

  return anomalies;
}
