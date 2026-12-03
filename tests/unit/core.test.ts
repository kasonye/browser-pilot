import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { synthesizePlaywrightLocator } from '../../src/causal/reporter.js';
import { installAgentSkills } from '../../src/interfaces/skill-installer.js';
import { computeSnapshotDelta, formatSnapshotText } from '../../src/perception/differ.js';
import type { SemanticNode } from '../../src/protocol/snapshot.js';

function mockNode(overrides: Partial<SemanticNode> & { ref: string; role: string; name: string }): SemanticNode {
  const states = overrides.states ?? {};
  const val = overrides.value ?? '';
  return {
    frameId: 'main',
    backendNodeId: 1,
    tag: 'button',
    interactive: true,
    box: { x: 10, y: 10, width: 100, height: 32 },
    inViewport: true,
    paintOrder: 1,
    occluded: false,
    states,
    depth: 1,
    signature: `${overrides.role}|${overrides.name}|${val}|${JSON.stringify(states)}|${overrides.occluded ? 'occ' : 'vis'}`,
    ...overrides,
  };
}

describe('Incremental Structural Delta & Skill Installer Unit Tests', () => {
  it('computes compact delta for added, modified, and removed semantic nodes', () => {
    const prev: SemanticNode[] = [
      mockNode({ ref: 'e1', role: 'textbox', name: 'Username', value: '' }),
      mockNode({ ref: 'e2', role: 'button', name: 'Sign In', states: { disabled: true } }),
      mockNode({ ref: 'e3', role: 'alert', name: 'Old Banner', interactive: false }),
    ];

    const curr: SemanticNode[] = [
      mockNode({ ref: 'e1', role: 'textbox', name: 'Username', value: 'alice01' }),
      mockNode({ ref: 'e2', role: 'button', name: 'Sign In', states: {} }),
      mockNode({ ref: 'e4', role: 'alert', name: 'Ready to submit', interactive: false }),
    ];

    const delta = computeSnapshotDelta(prev, curr);
    expect(delta.added.map((n) => n.ref)).toEqual(['e4']);
    expect(delta.removedRefs).toEqual(['e3']);
    expect(delta.changed).toHaveLength(2);

    const text = formatSnapshotText({
      mode: 'delta',
      url: 'http://localhost:3000/login',
      title: 'Login',
      viewport: { width: 1440, height: 900 },
      timestamp: Date.now(),
      scanDurationMs: 6.4,
      totalDomNodes: 120,
      visibleInteractiveCount: 2,
      occludedCount: 0,
      nodes: curr,
      delta,
    });

    expect(text).toContain('[Delta] +1 added, ~2 changed, -1 removed');
    expect(text).toContain('became enabled');
  });

  it('installs project-scoped SKILL.md and anti-blind-script rules cleanly and idempotently', () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-skill-test-'));
    try {
      const res1 = installAgentSkills({ projectDir: tmpProj, withRules: true, withMcp: true });
      expect(res1.installedPaths.length).toBeGreaterThanOrEqual(3);
      expect(res1.updatedRuleFiles).toHaveLength(3);
      expect(res1.updatedMcpFiles).toHaveLength(1);
      expect(fs.existsSync(path.join(tmpProj, '.github', 'skills', 'browser-pilot', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpProj, '.github', 'copilot-instructions.md'))).toBe(true);
      expect(fs.existsSync(path.join(tmpProj, '.vscode', 'mcp.json'))).toBe(true);

      // Second run must update idempotently without duplicating rule blocks
      installAgentSkills({ projectDir: tmpProj, withRules: true, withMcp: true });
      const geminiMd = fs.readFileSync(path.join(tmpProj, 'GEMINI.md'), 'utf8');
      const occurrences = geminiMd.split('browser-pilot-qa-rules:start').length - 1;
      expect(occurrences).toBe(1);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
    }
  });

  it('synthesizes strict-mode-safe Playwright locators across testId, domId, ARIA role, and React div onClick', () => {
    expect(
      synthesizePlaywrightLocator({
        ref: 'e1',
        tag: 'button',
        role: 'button',
        name: 'Save',
        testId: 'save-btn',
        interactiveSource: 'native',
      })
    ).toBe(`page.getByTestId("save-btn")`);

    expect(
      synthesizePlaywrightLocator({
        ref: 'e2',
        tag: 'input',
        role: 'textbox',
        name: 'Order Ref',
        domId: 'order:ref-01',
        interactiveSource: 'native',
      })
    ).toBe(`page.locator("[id=\\"order:ref-01\\"]")`);

    expect(
      synthesizePlaywrightLocator({
        ref: 'e3',
        tag: 'button',
        role: 'button',
        name: 'Delete',
        interactiveSource: 'native',
        ordinal: 2,
      })
    ).toBe(`page.getByRole("button", { name: "Delete" }).nth(2)`);

    expect(
      synthesizePlaywrightLocator({
        ref: 'e4',
        tag: 'div',
        role: 'button',
        name: 'Quick Approve Item',
        interactiveSource: 'react',
      })
    ).toBe(`page.getByText("Quick Approve Item", { exact: true })`);
  });
});
