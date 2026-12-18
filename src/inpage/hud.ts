import { HUD_ROOT_ID, SOM_ROOT_ID } from './types.js';

export class HudController {
  private hudFadeTimer?: number;
  private focusRingTimer?: number;
  private hudMoveAnimId?: number;
  private lastHudPos?: { x: number; y: number };

  private ensureHudRoot(): HTMLElement {
    let root = document.getElementById(HUD_ROOT_ID);
    if (!root) {
      root = document.createElement('div');
      root.id = HUD_ROOT_ID;
      root.style.cssText =
        'position:fixed;inset:0;pointer-events:none;z-index:2147483646;overflow:hidden;visibility:visible;font-family:system-ui,-apple-system,sans-serif;transition:opacity 240ms ease;';
      const styleTag = document.createElement('style');
      styleTag.textContent = `
        @keyframes __bp_ripple_anim {
          0% { transform: translate(-50%, -50%) scale(0.3); opacity: 0.9; }
          100% { transform: translate(-50%, -50%) scale(2.35); opacity: 0; }
        }
        @keyframes __bp_trail_fade {
          0% { transform: translate(-50%, -50%) scale(1); opacity: 0.42; }
          100% { transform: translate(-50%, -50%) scale(0.25); opacity: 0; }
        }
      `;
      root.appendChild(styleTag);

      const cursor = document.createElement('div');
      cursor.id = '__bp_hud_cursor__';
      cursor.style.cssText =
        'position:fixed;left:0;top:0;width:28px;height:28px;margin:-2px 0 0 -2px;will-change:transform;z-index:6;';

      const cursorInner = document.createElement('div');
      cursorInner.id = '__bp_hud_cursor_inner__';
      cursorInner.style.cssText =
        'width:28px;height:28px;transform-origin:3px 2px;transition:transform 85ms ease-out;';
      cursorInner.innerHTML = `<svg width="28" height="28" viewBox="0 0 26 26" fill="none" xmlns="http://www.w3.org/2000/svg" style="filter:drop-shadow(0 2px 5px rgba(15,23,42,0.38));"><path d="M2.4 2.1L9.6 21.8C9.95 22.7 11.2 22.75 11.62 21.88L14.55 15.85L20.68 13.02C21.55 12.62 21.52 11.37 20.63 11.01L2.4 2.1Z" fill="#1e293b" stroke="#ffffff" stroke-width="1.9" stroke-linejoin="round"/></svg>`;
      cursor.appendChild(cursorInner);
      root.appendChild(cursor);

      const focusRing = document.createElement('div');
      focusRing.id = '__bp_hud_focus_ring__';
      focusRing.style.cssText =
        'position:fixed;display:none;border:1.5px solid rgba(59,130,246,0.55);border-radius:4px;background:transparent;transition:opacity 150ms ease;z-index:2;';
      root.appendChild(focusRing);

      const pill = document.createElement('div');
      pill.id = '__bp_hud_pill__';
      pill.style.cssText =
        'position:fixed;right:14px;bottom:14px;padding:6px 13px;border-radius:999px;background:rgba(15,23,42,0.85);color:#f8fafc;font-size:12px;font-weight:500;letter-spacing:0.1px;box-shadow:0 4px 12px rgba(0,0,0,0.25);backdrop-filter:blur(6px);z-index:5;';
      root.appendChild(pill);

      (document.body ?? document.documentElement)?.appendChild(root);
    }
    root.style.visibility = 'visible';
    root.style.opacity = '1';
    if (this.hudFadeTimer) clearTimeout(this.hudFadeTimer);
    this.hudFadeTimer = window.setTimeout(() => {
      const r = document.getElementById(HUD_ROOT_ID);
      if (r) r.style.opacity = '0.4';
      const fr = document.getElementById('__bp_hud_focus_ring__');
      if (fr) fr.style.opacity = '0';
    }, 3200);
    return root;
  }

  public animateCursorTrajectory(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number,
    stepLabel: string,
    _targetBox?: { x: number; y: number; width: number; height: number }
  ): Promise<void> {
    const root = this.ensureHudRoot();
    const cursor = document.getElementById('__bp_hud_cursor__');
    const focusRing = document.getElementById('__bp_hud_focus_ring__');
    if (focusRing) {
      focusRing.style.opacity = '0';
      focusRing.style.display = 'none';
    }
    const pill = document.getElementById('__bp_hud_pill__');
    if (pill && stepLabel) {
      pill.textContent = `Browser-Pilot · ${stepLabel}`;
    }

    const startX = this.lastHudPos?.x ?? fromX;
    const startY = this.lastHudPos?.y ?? fromY;
    const dx = toX - startX;
    const dy = toY - startY;
    const dist = Math.hypot(dx, dy);

    if (!cursor || durationMs <= 0 || dist < 3) {
      if (cursor) {
        cursor.style.transition = 'none';
        cursor.style.transform = `translate3d(${Math.round(toX)}px, ${Math.round(toY)}px, 0)`;
      }
      this.lastHudPos = { x: toX, y: toY };
      return Promise.resolve();
    }

    if (this.hudMoveAnimId) {
      cancelAnimationFrame(this.hudMoveAnimId);
      this.hudMoveAnimId = undefined;
    }

    const arcMag = Math.min(42, dist * 0.09);
    const arcDir = startX <= toX ? -1 : 1;
    const normX = dist > 0 ? -dy / dist : 0;
    const normY = dist > 0 ? dx / dist : 0;
    const ctrlX = (startX + toX) / 2 + normX * arcMag * arcDir;
    const ctrlY = (startY + toY) / 2 + normY * arcMag * arcDir;

    cursor.style.transition = 'none';
    cursor.style.transform = `translate3d(${startX.toFixed(1)}px, ${startY.toFixed(1)}px, 0)`;

    const tStart = performance.now();
    let lastTrailTs = 0;

    return new Promise<void>((resolve) => {
      const step = (now: number) => {
        const rawT = Math.min(1, (now - tStart) / durationMs);
        const ease =
          rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;

        const inv = 1 - ease;
        const curX = inv * inv * startX + 2 * inv * ease * ctrlX + ease * ease * toX;
        const curY = inv * inv * startY + 2 * inv * ease * ctrlY + ease * ease * toY;

        cursor.style.transform = `translate3d(${curX.toFixed(1)}px, ${curY.toFixed(1)}px, 0)`;
        this.lastHudPos = { x: curX, y: curY };

        if (dist > 48 && rawT > 0.08 && rawT < 0.9 && now - lastTrailTs >= 26) {
          lastTrailTs = now;
          const dot = document.createElement('div');
          dot.style.cssText = `position:fixed;left:${Math.round(curX)}px;top:${Math.round(curY)}px;width:6px;height:6px;border-radius:50%;background:rgba(59,130,246,0.55);animation:__bp_trail_fade 240ms ease-out forwards;z-index:4;`;
          root.appendChild(dot);
          setTimeout(() => dot.remove(), 250);
        }

        if (rawT < 1) {
          this.hudMoveAnimId = requestAnimationFrame(step);
        } else {
          this.hudMoveAnimId = undefined;
          this.lastHudPos = { x: toX, y: toY };
          resolve();
        }
      };

      this.hudMoveAnimId = requestAnimationFrame(step);
    });
  }

  public showActionHud(
    x: number,
    y: number,
    stepLabel: string,
    targetBox?: { x: number; y: number; width: number; height: number },
    phase: 'move' | 'click' | 'type' = 'click',
    _glideMs = 210
  ): void {
    const root = this.ensureHudRoot();
    const cursor = document.getElementById('__bp_hud_cursor__');
    const cursorInner = document.getElementById('__bp_hud_cursor_inner__');

    if (cursor && x > 0 && y > 0) {
      cursor.style.transition = 'none';
      cursor.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      this.lastHudPos = { x, y };

      if (phase === 'click') {
        if (cursorInner) {
          cursorInner.style.transform = 'scale(0.82)';
          setTimeout(() => {
            cursorInner.style.transform = 'scale(1)';
          }, 110);
        }
        const ripple = document.createElement('div');
        ripple.style.cssText = `position:fixed;left:${Math.round(x)}px;top:${Math.round(y)}px;width:24px;height:24px;border-radius:50%;border:2px solid rgba(37,99,235,0.78);background:rgba(59,130,246,0.16);animation:__bp_ripple_anim 420ms ease-out forwards;z-index:4;`;
        root.appendChild(ripple);
        setTimeout(() => ripple.remove(), 440);
      }
    }

    const focusRing = document.getElementById('__bp_hud_focus_ring__');
    if (focusRing) {
      if (this.focusRingTimer) clearTimeout(this.focusRingTimer);
      if (targetBox && targetBox.width > 0 && targetBox.height > 0 && phase === 'click') {
        focusRing.style.left = `${targetBox.x - 1}px`;
        focusRing.style.top = `${targetBox.y - 1}px`;
        focusRing.style.width = `${targetBox.width + 2}px`;
        focusRing.style.height = `${targetBox.height + 2}px`;
        focusRing.style.display = 'block';
        focusRing.style.opacity = '0.85';
        this.focusRingTimer = window.setTimeout(() => {
          focusRing.style.opacity = '0';
          window.setTimeout(() => {
            if (focusRing.style.opacity === '0') focusRing.style.display = 'none';
          }, 160);
        }, 180);
      } else {
        focusRing.style.opacity = '0';
        focusRing.style.display = 'none';
      }
    }

    const pill = document.getElementById('__bp_hud_pill__');
    if (pill && stepLabel) {
      pill.textContent = `Browser-Pilot · ${stepLabel}`;
    }
  }

  public setHudVisibility(visible: boolean): void {
    const r = document.getElementById(HUD_ROOT_ID);
    if (r) r.style.visibility = visible ? 'visible' : 'hidden';
  }

  public renderSomOverlay(
    items: Array<{ ref: string; x: number; y: number; width: number; height: number }>
  ): void {
    this.clearSomOverlay();
    const container = document.createElement('div');
    container.id = SOM_ROOT_ID;
    container.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;font-family:Consolas,monospace;';

    const placedBadges: Array<{ x: number; y: number; w: number; h: number }> = [];
    const palette = ['#e11d48', '#2563eb', '#059669', '#d97706', '#7c3aed', '#0891b2'];

    items.forEach((item, idx) => {
      const color = palette[idx % palette.length];
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;left:${item.x}px;top:${item.y}px;width:${item.width}px;height:${item.height}px;border:2px solid ${color};border-radius:3px;box-sizing:border-box;background:${color}12;`;
      container.appendChild(box);

      const badgeW = item.ref.length * 8 + 10;
      const badgeH = 18;
      let bx = Math.max(0, item.x);
      let by = item.y >= badgeH + 2 ? item.y - badgeH : item.y + 2;

      for (let attempt = 0; attempt < 4; attempt++) {
        const collides = placedBadges.some(
          (p) => Math.abs(p.x - bx) < (p.w + badgeW) / 2 && Math.abs(p.y - by) < badgeH
        );
        if (!collides) break;
        bx = Math.min((window.innerWidth || 1440) - badgeW, bx + badgeW + 3);
      }
      placedBadges.push({ x: bx, y: by, w: badgeW, h: badgeH });

      const badge = document.createElement('div');
      badge.textContent = item.ref;
      badge.style.cssText = `position:fixed;left:${bx}px;top:${by}px;height:${badgeH}px;line-height:${badgeH}px;padding:0 4px;background:${color};color:#fff;font-size:11px;font-weight:700;border-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,0.35);white-space:nowrap;`;
      container.appendChild(badge);
    });

    (document.body ?? document.documentElement).appendChild(container);
  }

  public clearSomOverlay(): void {
    document.getElementById(SOM_ROOT_ID)?.remove();
  }
}
