import http from 'node:http';

const ARENA_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Browser-Pilot Torture Arena</title>
  <style>
    * { box-sizing: border-box; font-family: system-ui, sans-serif; }
    body { margin: 0; padding: 16px; background: #f8fafc; color: #0f172a; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
    .panel { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; }
    h2 { margin: 0 0 8px; font-size: 15px; }
    .btn { padding: 6px 12px; border-radius: 4px; border: 1px solid #64748b; background: #e2e8f0; cursor: pointer; margin-right: 6px; }
    .react-div-btn { display: inline-block; padding: 8px 14px; background: #dbeafe; border: 1px solid #3b82f6; border-radius: 4px; user-select: none; }
    /* Modal & Backdrop */
    #modal-backdrop { display: none; position: fixed; inset: 0; background: rgba(15, 23, 42, 0.55); z-index: 1000; align-items: center; justify-content: center; }
    #modal-backdrop.open { display: flex; }
    .modal-box { background: #fff; padding: 20px; border-radius: 8px; width: 420px; position: relative; z-index: 1001; }
    /* Partially occluded button: dead-center covered by a blocking badge */
    .partial-wrap { position: relative; display: inline-block; }
    #partial-confirm-btn { width: 160px; height: 48px; background: #10b981; color: #fff; border: none; border-radius: 6px; font-weight: 700; }
    .center-blocker { position: absolute; left: 60px; top: 14px; width: 40px; height: 20px; background: #f43f5e; color: #fff; font-size: 10px; display: flex; align-items: center; justify-content: center; z-index: 1005; }
    /* Scrollable container */
    #scroll-box { height: 120px; overflow-y: auto; border: 1px solid #94a3b8; padding: 8px; }
    .spacer { height: 420px; background: linear-gradient(#f1f5f9, #e2e8f0); display: flex; align-items: flex-start; padding: 6px; font-size: 12px; }
    /* Custom Dropzone */
    #custom-dropzone { border: 2px dashed #6366f1; padding: 14px; border-radius: 6px; text-align: center; cursor: pointer; }
  </style>
</head>
<body>
  <h1>Browser-Pilot Torture Test Arena <small id="sse-counter">SSE: 0</small></h1>

  <div class="grid">
    <!-- 1. Non-ARIA React Fiber <div onClick> + Controlled _valueTracker Input -->
    <section class="panel">
      <h2>1. React Fiber &amp; _valueTracker Trap</h2>
      <div id="react-fiber-div">Quick Approve Item</div>
      <span id="react-fiber-result">idle</span>
      <div style="margin-top: 10px;">
        <label for="controlled-input">Order Reference</label>
        <input id="controlled-input" type="text" placeholder="Enter Ref No" />
        <select id="priority-select">
          <option value="low">Low Priority</option>
          <option value="high">High Priority</option>
          <option value="urgent">Urgent Priority</option>
        </select>
        <button id="submit-controlled-btn" class="btn">Submit Controlled</button>
        <div id="controlled-output">none</div>
      </div>
    </section>

    <!-- 2. Occlusion Modal & Partial Center Occlusion -->
    <section class="panel">
      <h2>2. Z-Index Modal &amp; Partial Occlusion</h2>
      <button id="bg-victim-btn" class="btn" onclick="document.getElementById('bg-status').textContent='CLICKED_THROUGH_MODAL'">Background Action</button>
      <button id="open-modal-btn" class="btn">Open Security Modal</button>
      <span id="bg-status">safe</span>
    </section>

    <!-- 3. Hydration Lag Auto-Retry & Dead Silent No-Op Trap -->
    <section class="panel">
      <h2>3. Causal Verification Traps</h2>
      <button id="hydrating-btn" class="btn">Hydrating Save</button>
      <button id="dead-noop-btn" class="btn">Broken Ghost Button</button>
      <span id="causal-status">waiting</span>
    </section>

    <!-- 4. HTTP 200 Soft API Error & Real API Success -->
    <section class="panel">
      <h2>4. Full-Stack API Telemetry</h2>
      <button id="soft-error-btn" class="btn">Save Restricted Record</button>
      <button id="valid-api-btn" class="btn">Ping Healthy API</button>
      <span id="api-ui-status">ready</span>
    </section>

    <!-- 5. Nested Scroll Container -->
    <section class="panel">
      <h2>5. Nested Scroll Container</h2>
      <div id="scroll-box">
        <div class="spacer">Scroll down inside container to reveal Row #499...</div>
        <button id="deep-scroll-btn" class="btn" onclick="this.textContent='Row #499 Activated'">Activate Row #499</button>
      </div>
    </section>

    <!-- 6. Rich-Text Same-Origin Iframe & Custom Dropzone Upload -->
    <section class="panel">
      <h2>6. Rich-Text Iframe, Dropzone &amp; Popup Preview</h2>
      <iframe id="tinymce-mock" style="width:100%;height:70px;border:1px solid #94a3b8;"></iframe>
      <div id="custom-dropzone" role="button" aria-label="Attachment Dropzone">Drop Order PDF Here</div>
      <div id="upload-result">no-file</div>
      <button id="popup-preview-btn" class="btn" style="margin-top:8px;">Preview Letter Popup</button>
      <span id="popup-opener-status">idle</span>
    </section>

    <!-- 7. v0.2 Portal Combobox & Keystroke-Only Masked Date Input -->
    <section class="panel">
      <h2>7. Portal Combobox &amp; Masked Date Input</h2>
      <div id="portal-combobox" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-label="Department Combobox" style="display:inline-block;padding:6px 12px;border:1px solid #64748b;border-radius:4px;cursor:pointer;">Select Department</div>
      <span id="portal-combo-result">dept:none</span>
      <div style="margin-top:8px;">
        <input id="masked-date-input" type="text" aria-label="Effective Date Mask" placeholder="YYYYMMDD" />
        <span id="masked-date-output">mask:empty</span>
      </div>
    </section>

    <!-- 8. v0.2 React Remount Self-Healing, Spinner Quiescence & 40-Row Table Folding -->
    <section class="panel">
      <h2>8. Remount Healing, Spinner &amp; Table Folding</h2>
      <div id="remount-form"></div>
      <div id="remount-spinner" class="spinner-border" style="display:none;width:18px;height:18px;border:2px solid #2563eb;border-radius:50%;"></div>
      <span id="remount-status">remount:idle</span>
      <div style="margin-top:8px;">
        <button id="render-table-btn" class="btn">Render 40-Row Grid</button>
        <div id="large-table-host"></div>
      </div>
    </section>

    <!-- 9. v0.4 Native File Input & UI Smell Hygiene Lab -->
    <section class="panel">
      <h2>9. Native File Stream &amp; UI Smell Lab</h2>
      <input id="native-file-input" type="file" aria-label="Native File Picker" />
      <span id="native-file-result">native-file:none</span>
      <div style="margin-top:8px;">
        <button id="inject-smells-btn" class="btn">Inject UI Smells</button>
        <button id="clear-smells-btn" class="btn">Clear UI Smells</button>
        <div id="smells-host"></div>
      </div>
    </section>

    <!-- 10. v0.5 Dialog Policy, Export Download & Visual Diff Lab -->
    <section class="panel">
      <h2>10. Dialogs, CSV Download &amp; Visual Diff</h2>
      <button id="confirm-delete-btn" class="btn">Delete With Confirm</button>
      <button id="prompt-reason-btn" class="btn">Reject With Prompt</button>
      <a id="download-csv-link" href="/api/export.csv" download="orders-export.csv" class="btn" style="display:inline-block;text-decoration:none;color:#0f172a;">Export Orders CSV</a>
      <span id="dialog-result">dialog:none</span>
      <div style="margin-top:8px;">
        <button id="mutate-visual-btn" class="btn">Mutate Banner Style</button>
        <button id="reset-visual-btn" class="btn">Reset Banner Style</button>
        <div id="visual-banner" style="padding:8px;background:#e0f2fe;border-radius:4px;margin-top:6px;">Visual Status: Normal</div>
        <div id="dynamic-clock-box" role="status" aria-label="Dynamic Clock" style="padding:4px 8px;background:#fef3c7;border-radius:4px;margin-top:4px;display:inline-block;">Clock: 10:00:00</div>
        <button id="tick-clock-btn" class="btn">Tick Dynamic Clock</button>
      </div>
    </section>

    <!-- 11. v0.6 Gesture Affordance & Row Double-Click Precision Lab -->
    <section class="panel">
      <h2>11. Double-Click &amp; Row Gesture Lab</h2>
      <table id="gesture-table" style="width:100%;border-collapse:collapse;font-size:13px;">
        <tbody id="gesture-tbody">
          <tr id="dbl-only-row" style="border-bottom:1px solid #cbd5e1;">
            <td style="padding:6px;">DOC-1001</td>
            <td style="padding:6px;text-align:center;">
              <button id="row-inline-del" class="btn" onclick="event.stopPropagation(); document.getElementById('gesture-status').textContent='WRONG_NESTED_BTN';">Inline Delete</button>
            </td>
            <td style="padding:6px;">DblClick-Only Record</td>
          </tr>
          <tr id="select-or-open-row" style="cursor:pointer;">
            <td style="padding:6px;">DOC-1002</td>
            <td style="padding:6px;">Active</td>
            <td style="padding:6px;">Select Or DblClick Record</td>
          </tr>
        </tbody>
      </table>
      <span id="gesture-status">gesture:idle</span>
    </section>

    <!-- 12. v0.7 Shadow DOM, Combo Keys, Canvas Coords & Conditional Async Wait Lab -->
    <section class="panel">
      <h2>12. v0.7 Shadow DOM, Combo Keys, Canvas &amp; Async Wait</h2>
      <div id="shadow-host"></div>
      <span id="shadow-status">shadow:idle</span>
      <div style="margin-top:8px;">
        <canvas id="hit-canvas" width="120" height="44" style="border:1px solid #475569;background:#eff6ff;vertical-align:middle;"></canvas>
        <span id="canvas-status">canvas:idle</span>
        <span id="shortcut-status" style="margin-left:8px;">shortcut:idle</span>
      </div>
      <div style="margin-top:8px;">
        <button id="delayed-job-btn" class="btn">Trigger Delayed Job</button>
        <span id="delayed-job-status">job:idle</span>
      </div>
    </section>

    <!-- 13. v0.8 Closed Shadow DOM, Nested Iframe, Dynamic FileChooser, Async Search Combobox, HTML5 DnD & Wrap Scroll -->
    <section class="panel">
      <h2>13. v0.8 Closed Shadow, Nested Iframe, Async Combo &amp; DnD</h2>
      <div id="closed-shadow-host"></div>
      <div style="margin-top:6px;">
        <iframe id="nested-outer-iframe" style="width:100%;height:56px;border:1px solid #94a3b8;"></iframe>
        <span id="nested-iframe-status">nested:idle</span>
      </div>
      <div style="margin-top:6px;">
        <button id="dynamic-chooser-btn" class="btn">Dynamic File Chooser</button>
        <span id="dynamic-chooser-status">chooser:idle</span>
      </div>
      <div style="margin-top:6px;">
        <div id="async-search-combo" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="async-combo-popup" aria-label="Async Country Search" style="display:inline-block;padding:5px 10px;border:1px solid #64748b;border-radius:4px;cursor:pointer;">Pick Country</div>
        <span id="async-combo-status">country:none</span>
      </div>
      <div style="margin-top:6px;display:flex;gap:10px;align-items:center;">
        <div id="dnd-source" draggable="true" style="padding:5px 10px;background:#fef08a;border:1px solid #ca8a04;border-radius:4px;cursor:grab;">Drag Ticket #42</div>
        <div id="dnd-target" style="padding:5px 14px;background:#dcfce7;border:1px dashed #16a34a;border-radius:4px;">Done Column</div>
        <span id="dnd-status">dnd:idle</span>
      </div>
      <div id="wrap-scroll-box" style="margin-top:6px;height:68px;overflow-y:auto;border:1px solid #94a3b8;padding:4px;">
        <div id="top-wrap-target" style="padding:4px;background:#e0e7ff;">TOP_WRAP_ITEM</div>
        <div style="height:420px;padding:6px;">Middle filler area...</div>
        <div style="padding:4px;">Bottom anchor</div>
      </div>
    </section>

    <!-- 14. v1.0 Production Readiness Lab (Multi-root Shadow Mutation, ProseMirror, Icon Buttons, Form Errors, Password, Transient Ready, Dynamic Batch, Response Patch, Card Folding & Cross-Origin OOP-Iframe) -->
    <section class="panel">
      <h2>14. v1.0 Production Readiness Lab</h2>
      <div id="shadow-local-counter-host"></div>
      <div style="margin-top:6px;">
        <div id="pm-editor" class="ProseMirror" contenteditable="true" role="textbox" aria-label="ProseMirror Notes" style="border:1px solid #94a3b8;padding:4px 8px;min-height:28px;">Old draft</div>
        <span id="pm-status">pm:idle</span>
      </div>
      <div style="margin-top:6px;">
        <button id="svg-archive-btn" class="btn"><svg width="16" height="16" viewBox="0 0 16 16"><title>Archive Order</title><rect x="2" y="2" width="12" height="12" fill="#334155"/></svg></button>
        <button id="icon-trash-btn" class="btn"><i class="lucide-trash-2"></i></button>
        <span id="icon-status">icon:idle</span>
      </div>
      <div style="margin-top:6px;">
        <input id="invalid-email-input" type="email" aria-label="Corporate Email" aria-invalid="true" aria-describedby="invalid-email-err" value="bad-email" style="width:140px;" />
        <span id="invalid-email-err" style="color:#dc2626;font-size:12px;">Invalid corporate email</span>
        <input id="vault-password-input" type="password" aria-label="Vault Password" style="width:110px;margin-left:6px;" />
      </div>
      <div style="margin-top:6px;">
        <button id="arm-transient-btn" class="btn">Arm Transient Button</button>
        <button id="transient-ready-btn" class="btn">Transient Target</button>
        <span id="transient-status">transient:idle</span>
      </div>
      <div style="margin-top:6px;">
        <button id="open-dyn-modal-btn" class="btn">Open Dynamic Confirm</button>
        <button id="fetch-profile-btn" class="btn">Fetch Profile</button>
        <button id="render-cards-btn" class="btn">Render 12 Cards</button>
        <span id="v1-misc-status">misc:idle</span>
      </div>
      <div id="dyn-modal-host"></div>
      <div id="card-list-host" role="list"></div>
      <div style="margin-top:6px;">
        <iframe id="oop-cross-origin-frame" src="__OOP_FRAME_URL__" style="width:48%;height:46px;border:1px solid #0284c7;"></iframe>
        <iframe id="same-site-xo-frame" src="__SAME_SITE_XO_URL__" style="width:48%;height:46px;border:1px solid #7c3aed;"></iframe>
      </div>
    </section>
  </div>

  <!-- Modal Overlay -->
  <div id="modal-backdrop">
    <div class="modal-box" role="dialog" aria-label="Security Confirmation">
      <h3>Security Confirmation</h3>
      <p>Center of confirm button is blocked by badge; safe-point solver must click quadrant!</p>
      <div class="partial-wrap">
        <button id="partial-confirm-btn">Confirm Clearance</button>
        <div class="center-blocker" onclick="event.stopPropagation();">BADGE</div>
      </div>
      <button id="close-modal-btn" class="btn" style="margin-left:10px;">Cancel Modal</button>
    </div>
  </div>

  <script>
    // 1. Persistent SSE Stream (breaks naive networkidle!)
    const es = new EventSource('/api/sse');
    es.onmessage = (e) => {
      // Update title attribute silently or counter without noisy mutations
      window.__lastSse = e.data;
    };

    // 2. Attach simulated React __reactProps$ onto plain <div> with NO role & NO cursor:pointer!
    const fiberDiv = document.getElementById('react-fiber-div');
    fiberDiv['__reactProps$99x'] = {
      label: 'Quick Approve Item',
      onClick: () => {
        document.getElementById('react-fiber-result').textContent = 'APPROVED_VIA_FIBER';
      }
    };
    fiberDiv.addEventListener('click', () => fiberDiv['__reactProps$99x'].onClick());

    // 3. Simulate React _valueTracker Controlled Input Trap!
    // If automation mutates input.value WITHOUT resetting _valueTracker, internalControlledValue stays empty!
    const ctrlInput = document.getElementById('controlled-input');
    let internalTrackerVal = '';
    let reactControlledState = '';
    ctrlInput._valueTracker = {
      getValue() { return internalTrackerVal; },
      setValue(v) { internalTrackerVal = String(v); }
    };
    ctrlInput.addEventListener('input', () => {
      if (ctrlInput.value !== internalTrackerVal) {
        internalTrackerVal = ctrlInput.value;
        reactControlledState = ctrlInput.value;
      }
    });
    document.getElementById('submit-controlled-btn').addEventListener('click', () => {
      const prio = document.getElementById('priority-select').value;
      if (!reactControlledState) {
        // Trigger unexpected validation modal to also test Guarded Batch Circuit Breaker!
        document.getElementById('modal-backdrop').classList.add('open');
        document.getElementById('controlled-output').textContent = 'VALIDATION_BLOCKED';
        return;
      }
      document.getElementById('controlled-output').textContent = 'SUBMITTED:' + reactControlledState + ':' + prio;
    });

    // 4. Modal & Partial Occlusion handlers
    document.getElementById('open-modal-btn').addEventListener('click', () => {
      document.getElementById('modal-backdrop').classList.add('open');
    });
    document.getElementById('close-modal-btn').addEventListener('click', () => {
      document.getElementById('modal-backdrop').classList.remove('open');
    });
    document.getElementById('partial-confirm-btn').addEventListener('click', () => {
      document.getElementById('bg-status').textContent = 'MODAL_CONFIRMED_SAFELY';
      document.getElementById('modal-backdrop').classList.remove('open');
    });

    // 5. Hydration Lag Button: ignores first click, activates 40ms after first click attempt!
    let hydrated = false;
    const hydBtn = document.getElementById('hydrating-btn');
    hydBtn.addEventListener('mousedown', () => {
      if (!hydrated) {
        setTimeout(() => { hydrated = true; }, 35);
      }
    });
    hydBtn.addEventListener('click', () => {
      if (!hydrated) return; // First click silently drops!
      document.getElementById('causal-status').textContent = 'HYDRATED_SAVED_OK';
    });

    // Dead Ghost Button: intentionally does nothing at all!
    document.getElementById('dead-noop-btn').addEventListener('click', () => {
      // Buggy handler: complete no-op
    });

    // 6. Soft API Error (HTTP 200 with code: 5001, success: false)
    document.getElementById('soft-error-btn').addEventListener('click', async () => {
      document.getElementById('api-ui-status').textContent = 'requesting...';
      const r = await fetch('/api/save-restricted', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: 'ORD-2026-0042' })
      });
      const data = await r.json();
      document.getElementById('api-ui-status').textContent = 'done:' + data.code;
    });

    document.getElementById('valid-api-btn').addEventListener('click', async () => {
      try {
        const r = await fetch('/api/healthy');
        const data = await r.json();
        document.getElementById('api-ui-status').textContent = r.ok
          ? 'healthy:' + data.data
          : 'http_err:' + r.status + ':' + (data.error || '');
      } catch (err) {
        document.getElementById('api-ui-status').textContent = 'net_aborted';
      }
    });

    // 7. Rich-Text Same-Origin Iframe Setup (includes cross-realm native <input> for v0.7 test!)
    const ifr = document.getElementById('tinymce-mock');
    ifr.contentDocument.open();
    ifr.contentDocument.write('<!DOCTYPE html><html><body style="margin:6px;"><div id="rte-body" contenteditable="true" role="textbox" aria-label="Rich Memo Editor">Initial memo</div><input id="iframe-native-input" type="text" aria-label="Iframe Native Field" style="margin-top:4px;" /></body></html>');
    ifr.contentDocument.close();

    // 8. Custom Drag-and-Drop Dropzone
    const dz = document.getElementById('custom-dropzone');
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) {
        document.getElementById('upload-result').textContent = 'UPLOADED:' + files[0].name + ':' + files[0].size;
      }
    });

    // 9. Synchronous shared-renderer window.open + async API + popup.location.replace
    document.getElementById('popup-preview-btn').addEventListener('click', async () => {
      const popup = window.open('/preview-popup?preparing=1', '_blank');
      if (!popup) {
        document.getElementById('popup-opener-status').textContent = 'POPUP_BLOCKED';
        return;
      }
      document.getElementById('popup-opener-status').textContent = 'PREPARING';
      const r = await fetch('/api/healthy');
      const d = await r.json();
      if (!popup.closed) {
        popup.location.replace('/preview-popup?ready=' + d.data);
        document.getElementById('popup-opener-status').textContent = 'PREVIEW_OPENED:' + d.data;
      }
    });

    // 10. Custom Portal Combobox (mounts floating [role="listbox"] directly in document.body after 30ms)
    const comboTrigger = document.getElementById('portal-combobox');
    comboTrigger.addEventListener('click', () => {
      if (document.getElementById('floating-portal-listbox')) return;
      comboTrigger.setAttribute('aria-expanded', 'true');
      setTimeout(() => {
        const portal = document.createElement('div');
        portal.id = 'floating-portal-listbox';
        portal.setAttribute('role', 'listbox');
        portal.style.cssText = 'position:fixed;left:40px;top:420px;width:200px;background:#fff;border:1px solid #334155;border-radius:6px;box-shadow:0 8px 20px rgba(0,0,0,0.2);z-index:2000;padding:4px;';
        ['Engineering', 'Cybersecurity', 'Global Operations'].forEach((dept) => {
          const opt = document.createElement('div');
          opt.setAttribute('role', 'option');
          opt.style.cssText = 'padding:6px 10px;cursor:pointer;';
          opt.textContent = dept;
          opt.addEventListener('click', () => {
            comboTrigger.textContent = dept;
            comboTrigger.setAttribute('aria-expanded', 'false');
            document.getElementById('portal-combo-result').textContent = 'DEPT_SELECTED:' + dept;
            portal.remove();
          });
          portal.appendChild(opt);
        });
        document.body.appendChild(portal);
      }, 30);
    });

    // 11. Masked Date Input that REJECTS direct .value assignment unless driven by real keydown events!
    const maskInput = document.getElementById('masked-date-input');
    let digitStream = '';
    maskInput.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace') {
        digitStream = '';
        maskInput.value = '';
        e.preventDefault();
      } else if (/^[0-9]$/.test(e.key) && digitStream.length < 8) {
        digitStream += e.key;
        const formatted = digitStream.length === 8
          ? digitStream.slice(0, 4) + '-' + digitStream.slice(4, 6) + '-' + digitStream.slice(6, 8)
          : digitStream;
        maskInput.value = formatted;
        document.getElementById('masked-date-output').textContent = 'MASKED:' + formatted;
        e.preventDefault();
      }
    });
    maskInput.addEventListener('input', () => {
      // Wipe direct programmatic .value assignments that bypassed keydown!
      const expected = digitStream.length === 8
        ? digitStream.slice(0, 4) + '-' + digitStream.slice(4, 6) + '-' + digitStream.slice(6, 8)
        : digitStream;
      if (maskInput.value !== expected) {
        maskInput.value = expected;
      }
    });

    // 12. React Full Subtree Unmount/Remount Trap + Transient Spinner Submit
    let remountState = { name: '', email: '' };
    function renderRemountForm() {
      const host = document.getElementById('remount-form');
      // Replacing innerHTML completely destroys old DOM nodes, invalidating naive element handles!
      host.innerHTML =
        '<input id="rm-name" type="text" aria-label="Applicant Name" value="' + remountState.name + '" style="width:110px;margin-right:4px;" />' +
        '<input id="rm-email" type="text" aria-label="Contact Email" value="' + remountState.email + '" style="width:130px;margin-right:4px;" />' +
        '<button id="rm-submit" class="btn">Async Spinner Submit</button>';

      document.getElementById('rm-name').addEventListener('change', (e) => {
        remountState.name = e.target.value;
        // Trigger full subtree unmount + remount on change!
        renderRemountForm();
      });
      document.getElementById('rm-email').addEventListener('input', (e) => {
        remountState.email = e.target.value;
      });
      document.getElementById('rm-submit').addEventListener('click', () => {
        const sp = document.getElementById('remount-spinner');
        sp.style.display = 'inline-block';
        document.getElementById('remount-status').textContent = 'loading...';
        setTimeout(() => {
          sp.style.display = 'none';
          document.getElementById('remount-status').textContent = 'REMOUNT_OK:' + remountState.name + ':' + remountState.email;
        }, 130);
      });
    }
    renderRemountForm();

    // 13. 40-Row Data Grid + Post-Table Pagination Button
    document.getElementById('render-table-btn').addEventListener('click', () => {
      let rowsHtml = '<table><thead><tr><th>ID</th><th>Item</th></tr></thead><tbody>';
      for (let i = 1; i <= 40; i++) {
        rowsHtml += '<tr><td>#' + i + '</td><td>Record Item ' + i + '</td></tr>';
      }
      rowsHtml += '</tbody></table><button id="next-page-btn" class="btn">Next Page &gt;</button>';
      document.getElementById('large-table-host').innerHTML = rowsHtml;
    });

    // 14. Native <input type="file"> & UI Smell Lab
    document.getElementById('native-file-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      document.getElementById('native-file-result').textContent = f
        ? 'NATIVE_FILE:' + f.name + ':' + f.size
        : 'native-file:none';
    });

    document.getElementById('inject-smells-btn').addEventListener('click', () => {
      document.getElementById('smells-host').innerHTML =
        '<div style="margin-top:6px;">Invoice Total: $NaN — Customer: [object Object]</div>' +
        '<img src="/missing-404-badge.png" alt="Broken Badge" style="width:42px;height:42px;display:inline-block;" />' +
        '<div style="position:relative;height:36px;margin-top:4px;">' +
          '<button class="btn" style="position:absolute;left:0;top:0;width:110px;height:32px;">Overlap Alpha</button>' +
          '<button class="btn" style="position:absolute;left:12px;top:1px;width:110px;height:32px;">Overlap Beta</button>' +
        '</div>';
    });

    document.getElementById('clear-smells-btn').addEventListener('click', () => {
      document.getElementById('smells-host').innerHTML = '';
    });

    // 15. Native confirm/prompt Dialogs & Visual Diff Mutation
    document.getElementById('confirm-delete-btn').addEventListener('click', () => {
      const ok = window.confirm('Delete record permanently?');
      document.getElementById('dialog-result').textContent = ok ? 'CONFIRM_ACCEPTED' : 'CONFIRM_DISMISSED';
    });

    document.getElementById('prompt-reason-btn').addEventListener('click', () => {
      const val = window.prompt('Enter rejection reason:', 'default-reason');
      document.getElementById('dialog-result').textContent = 'PROMPT:' + String(val);
    });

    document.getElementById('mutate-visual-btn').addEventListener('click', () => {
      const b = document.getElementById('visual-banner');
      b.style.background = '#e11d48';
      b.style.color = '#ffffff';
      b.style.padding = '26px';
      b.textContent = 'Visual Status: REGRESSED_BANNER';
    });

    document.getElementById('reset-visual-btn').addEventListener('click', () => {
      const b = document.getElementById('visual-banner');
      b.style.background = '#e0f2fe';
      b.style.color = '#0f172a';
      b.style.padding = '8px';
      b.textContent = 'Visual Status: Normal';
    });

    // 16. v0.6 Row Double-Click & Vue 3 _vei / React __reactProps$ Gesture Introspection
    const dblOnlyRow = document.getElementById('dbl-only-row');
    const openDblOnly = () => {
      document.getElementById('gesture-status').textContent = 'OPENED_DBL_ONLY:DOC-1001';
    };
    dblOnlyRow['__reactProps$77z'] = { onDoubleClick: openDblOnly };
    dblOnlyRow.addEventListener('dblclick', openDblOnly);

    const dualRow = document.getElementById('select-or-open-row');
    const selectDual = () => {
      document.getElementById('gesture-status').textContent = 'ROW_SELECTED:DOC-1002';
    };
    const enterDual = () => {
      document.getElementById('gesture-status').textContent = 'ENTERED_DETAIL:DOC-1002';
    };
    dualRow._vei = {
      onClick: { value: selectDual },
      onDblclick: { value: enterDual },
    };
    dualRow.addEventListener('click', selectDual);
    dualRow.addEventListener('dblclick', enterDual);

    // 17. v0.7 Shadow DOM component, Dynamic Clock Mask, Control+K shortcut, Canvas click & Delayed Async Job
    document.getElementById('tick-clock-btn').addEventListener('click', () => {
      const box = document.getElementById('dynamic-clock-box');
      box.style.background = '#f97316';
      box.style.color = '#ffffff';
      box.textContent = 'Clock: 23:59:59';
    });

    const shadowHost = document.getElementById('shadow-host');
    const sr = shadowHost.attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="shadow-approve-btn" style="padding:6px 12px;background:#0ea5e9;color:#fff;border:none;border-radius:4px;cursor:pointer;">Shadow Approve</button>';
    sr.getElementById('shadow-approve-btn').addEventListener('click', () => {
      document.getElementById('shadow-status').textContent = 'SHADOW_CLICKED_OK';
    });

    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        document.getElementById('shortcut-status').textContent = 'SHORTCUT_CTRL_K_OK';
      }
    });

    document.getElementById('hit-canvas').addEventListener('click', (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const cx = Math.round(e.clientX - r.left);
      const cy = Math.round(e.clientY - r.top);
      document.getElementById('canvas-status').textContent = 'CANVAS_CLICKED:' + cx + ',' + cy;
    });

    document.getElementById('delayed-job-btn').addEventListener('click', () => {
      document.getElementById('delayed-job-status').textContent = 'job:running';
      console.warn('DELAYED_JOB_WARN');
      setTimeout(() => {
        document.getElementById('delayed-job-status').textContent = 'DELAYED_JOB_FINISHED';
      }, 320);
    });

    // 18. v0.8 Closed Shadow DOM (only pierceable via attachShadow preload hook!)
    const closedHost = document.getElementById('closed-shadow-host');
    const closedRoot = closedHost.attachShadow({ mode: 'closed' });
    closedRoot.innerHTML =
      '<button id="closed-btn" style="padding:5px 10px;background:#7c3aed;color:#fff;border:none;border-radius:4px;cursor:pointer;">Closed Shadow Trigger</button>' +
      '<span id="closed-out" style="margin-left:8px;">closed:idle</span>';
    closedRoot.getElementById('closed-btn').addEventListener('click', () => {
      setTimeout(() => {
        closedRoot.getElementById('closed-out').textContent = 'CLOSED_SHADOW_OK';
      }, 60);
    });

    // 19. v0.8 2-Level Nested Same-Origin Iframe
    const outerIfr = document.getElementById('nested-outer-iframe');
    outerIfr.contentDocument.open();
    outerIfr.contentDocument.write('<!DOCTYPE html><html><body style="margin:4px;"><iframe id="nested-inner-iframe" style="width:100%;height:42px;border:1px solid #cbd5e1;"></iframe></body></html>');
    outerIfr.contentDocument.close();
    const innerIfr = outerIfr.contentDocument.getElementById('nested-inner-iframe');
    innerIfr.contentDocument.open();
    innerIfr.contentDocument.write('<!DOCTYPE html><html><body style="margin:4px;"><button id="nested-btn" style="padding:4px 10px;cursor:pointer;">Nested Frame Button</button></body></html>');
    innerIfr.contentDocument.close();
    innerIfr.contentDocument.getElementById('nested-btn').addEventListener('click', () => {
      document.getElementById('nested-iframe-status').textContent = 'NESTED_IFRAME_OK';
    });

    // 20. v0.8 Dynamic Detached <input type="file"> File Chooser Trigger
    document.getElementById('dynamic-chooser-btn').addEventListener('click', () => {
      const detachedInput = document.createElement('input');
      detachedInput.type = 'file';
      detachedInput.addEventListener('change', () => {
        const f = detachedInput.files && detachedInput.files[0];
        if (f) {
          document.getElementById('dynamic-chooser-status').textContent = 'DYNAMIC_CHOOSER:' + f.name + ':' + f.size;
        }
      });
      detachedInput.click();
    });

    // 21. v0.8 Searchable Async Portal Combobox (options ONLY mount after typing into search input!)
    const asyncCombo = document.getElementById('async-search-combo');
    asyncCombo.addEventListener('click', () => {
      if (document.getElementById('async-combo-popup')) return;
      asyncCombo.setAttribute('aria-expanded', 'true');
      const pop = document.createElement('div');
      pop.id = 'async-combo-popup';
      pop.style.cssText = 'position:fixed;left:40px;top:360px;width:220px;background:#fff;border:1px solid #334155;border-radius:6px;padding:6px;z-index:2100;box-shadow:0 8px 20px rgba(0,0,0,0.2);';
      const searchInp = document.createElement('input');
      searchInp.type = 'search';
      searchInp.placeholder = 'Search country...';
      searchInp.style.cssText = 'width:100%;padding:4px 6px;margin-bottom:4px;';
      const list = document.createElement('div');
      list.setAttribute('role', 'listbox');
      list.textContent = 'Type to search...';
      const catalog = ['Singapore', 'Switzerland', 'Sweden', 'Japan'];
      searchInp.addEventListener('input', () => {
        const q = searchInp.value.trim().toLowerCase();
        setTimeout(() => {
          list.innerHTML = '';
          catalog.filter((c) => q && c.toLowerCase().includes(q)).forEach((country) => {
            const opt = document.createElement('div');
            opt.setAttribute('role', 'option');
            opt.style.cssText = 'padding:5px 8px;cursor:pointer;';
            opt.textContent = country;
            opt.addEventListener('click', () => {
              asyncCombo.textContent = country;
              asyncCombo.setAttribute('aria-expanded', 'false');
              document.getElementById('async-combo-status').textContent = 'COUNTRY:' + country;
              pop.remove();
            });
            list.appendChild(opt);
          });
        }, 55);
      });
      pop.appendChild(searchInp);
      pop.appendChild(list);
      document.body.appendChild(pop);
      searchInp.focus();
    });

    // 22. v0.8 HTML5 Native Drag-and-Drop with DataTransfer
    const dndSrc = document.getElementById('dnd-source');
    const dndDst = document.getElementById('dnd-target');
    dndSrc.addEventListener('dragstart', (e) => {
      if (e.dataTransfer) e.dataTransfer.setData('text/plain', 'TICKET-42');
    });
    dndDst.addEventListener('dragover', (e) => e.preventDefault());
    dndDst.addEventListener('drop', (e) => {
      e.preventDefault();
      const payload = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
      document.getElementById('dnd-status').textContent = 'HTML5_DND_OK:' + (payload || 'DROPPED');
    });

    // 23. v0.8 Pre-scrolled container to test upward wrap-around scrollToFind
    const wrapBox = document.getElementById('wrap-scroll-box');
    wrapBox.scrollTop = wrapBox.scrollHeight;

    // 24. v1.0 Closed Shadow DOM local-only counter (zero light DOM mutations — tests multi-root MutationObserver preventing double-click!)
    const localShadowHost = document.getElementById('shadow-local-counter-host');
    const localShadowRoot = localShadowHost.attachShadow({ mode: 'closed' });
    localShadowRoot.innerHTML =
      '<button id="shadow-once-btn" style="padding:4px 10px;cursor:pointer;">Increment Shadow Once</button>' +
      '<span id="shadow-once-val" style="margin-left:8px;">SHADOW_COUNT:0</span>';
    let shadowCount = 0;
    localShadowRoot.getElementById('shadow-once-btn').addEventListener('click', () => {
      shadowCount++;
      localShadowRoot.getElementById('shadow-once-val').textContent = 'SHADOW_COUNT:' + shadowCount;
    });

    // 25. v1.0 ProseMirror-like structured contenteditable (requires real Input.insertText, tracks inputType!)
    const pmEl = document.getElementById('pm-editor');
    pmEl.addEventListener('input', (e) => {
      if (e.isTrusted) {
        document.getElementById('pm-status').textContent = 'PM_TYPED:' + pmEl.innerText.trim();
      }
    });

    // 26. v1.0 Nameless SVG & Icon buttons
    document.getElementById('svg-archive-btn').addEventListener('click', () => {
      document.getElementById('icon-status').textContent = 'ARCHIVED_BY_SVG_TITLE';
    });
    document.getElementById('icon-trash-btn').addEventListener('click', () => {
      document.getElementById('icon-status').textContent = 'TRASHED_BY_ICON_CLASS';
    });

    // 27. v1.0 Transiently disabled button (re-enables after 140ms)
    document.getElementById('arm-transient-btn').addEventListener('click', () => {
      const tb = document.getElementById('transient-ready-btn');
      tb.disabled = true;
      document.getElementById('transient-status').textContent = 'transient:armed';
      setTimeout(() => { tb.disabled = false; }, 140);
    });
    document.getElementById('transient-ready-btn').addEventListener('click', () => {
      document.getElementById('transient-status').textContent = 'TRANSIENT_CLICKED_OK';
    });

    // 28. v1.0 Dynamic confirm modal for mid-batch semantic target query
    document.getElementById('open-dyn-modal-btn').addEventListener('click', () => {
      document.getElementById('dyn-modal-host').innerHTML =
        '<div role="dialog" aria-label="Dynamic Confirm Modal" style="position:fixed;right:20px;top:20px;background:#fff;border:2px solid #2563eb;padding:12px;z-index:2500;">' +
        '<button id="dyn-confirm-ok" class="btn">Confirm Dynamic Action</button></div>';
      document.getElementById('dyn-confirm-ok').addEventListener('click', () => {
        document.getElementById('dyn-modal-host').innerHTML = '';
        document.getElementById('v1-misc-status').textContent = 'DYN_BATCH_CONFIRMED';
      });
    });

    // 29. v1.0 Response-stage JSON patching target (/api/profile)
    document.getElementById('fetch-profile-btn').addEventListener('click', async () => {
      const r = await fetch('/api/profile');
      const d = await r.json();
      document.getElementById('v1-misc-status').textContent = 'PROFILE:' + d.user + ':' + d.role;
    });

    // 30. v1.0 12-item card list for generic listitem folding
    document.getElementById('render-cards-btn').addEventListener('click', () => {
      let html = '';
      for (let i = 1; i <= 12; i++) {
        html += '<div role="listitem" style="padding:2px;">Card Feed Entry #' + i + '</div>';
      }
      document.getElementById('card-list-host').innerHTML = html;
    });
  </script>
</body>
</html>`;

export interface ArenaServer {
  url: string;
  oopUrl: string;
  port: number;
  oopPort: number;
  close: () => Promise<void>;
}

const OOP_FRAME_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Cross-Origin OOP Frame</title></head>
<body style="margin:4px;font-family:system-ui,sans-serif;">
  <button id="oop-once-btn" style="padding:4px 10px;cursor:pointer;">OOP Cross-Origin Action</button>
  <span id="oop-count-out" style="margin-left:8px;">OOP_COUNT:0</span>
  <script>
    let oopCount = 0;
    document.getElementById('oop-once-btn').addEventListener('click', () => {
      oopCount++;
      document.getElementById('oop-count-out').textContent = 'OOP_COUNT:' + oopCount;
    });
  </script>
</body>
</html>`;

const SAME_SITE_XO_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Same-Site Cross-Origin Frame</title></head>
<body style="margin:4px;font-family:system-ui,sans-serif;">
  <button id="same-site-xo-btn" style="padding:4px 10px;cursor:pointer;">Same-Site XO Action</button>
  <span id="same-site-xo-out" style="margin-left:8px;">SAME_SITE_XO:0</span>
  <script>
    let xoCount = 0;
    document.getElementById('same-site-xo-btn').addEventListener('click', () => {
      xoCount++;
      document.getElementById('same-site-xo-out').textContent = 'SAME_SITE_XO:' + xoCount;
    });
  </script>
</body>
</html>`;

export async function startArenaServer(): Promise<ArenaServer> {
  const sseClients = new Set<http.ServerResponse>();

  // Secondary HTTP server on dual-stack ephemeral port:
  // - http://localhost:<oopPort>/oop-frame -> true Cross-Site Out-Of-Process Iframe (separate Chromium renderer process)
  // - http://127.0.0.1:<oopPort>/same-site-frame -> Same-Site Cross-Origin Iframe (same renderer process, blocked by SOP!)
  const oopServer = http.createServer((req, res) => {
    if ((req.url ?? '/').startsWith('/oop-frame')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(OOP_FRAME_HTML);
      return;
    }
    if ((req.url ?? '/').startsWith('/same-site-frame')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SAME_SITE_XO_HTML);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise<void>((resolve) => {
    oopServer.listen(0, () => resolve());
  });
  const oopAddr = oopServer.address() as { port: number };
  const oopUrl = `http://localhost:${oopAddr.port}/oop-frame`;
  const sameSiteXoUrl = `http://127.0.0.1:${oopAddr.port}/same-site-frame`;
  const renderedArenaHtml = ARENA_HTML.replace('__OOP_FRAME_URL__', oopUrl).replace(
    '__SAME_SITE_XO_URL__',
    sameSiteXoUrl
  );

  const server = http.createServer((req, res) => {
    const u = req.url ?? '/';

    if (u === '/' || u.startsWith('/?')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderedArenaHtml);
      return;
    }

    if (u === '/api/profile') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ user: 'alice', role: 'viewer' }));
      return;
    }

    if (u.startsWith('/preview-popup')) {
      const parsed = new URL(u, 'http://127.0.0.1');
      const ready = parsed.searchParams.get('ready');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        `<!DOCTYPE html><html><head><title>${ready ? 'Letter Preview Ready' : 'Preparing Preview...'}</title></head><body><h1>${
          ready ? `Letter Preview Ready: ${ready}` : 'Preparing letter preview...'
        }</h1></body></html>`
      );
      return;
    }

    if (u === '/api/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('data: connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (u === '/api/save-restricted') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 5001,
            success: false,
            message: 'Insufficient Role Permission for Restricted Resource',
          })
        );
      }, 25);
      return;
    }

    if (u === '/api/healthy') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, success: true, data: 'pong' }));
      }, 20);
      return;
    }

    if (u === '/api/export.csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="orders-export.csv"',
      });
      res.end('order_id,priority,status\nORD-2026-0042,urgent,APPROVED\n');
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  const interval = setInterval(() => {
    for (const c of sseClients) {
      c.write(`data: tick-${Date.now()}\n\n`);
    }
  }, 250);
  interval.unref();

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as { port: number };
  return {
    port: addr.port,
    oopPort: oopAddr.port,
    url: `http://127.0.0.1:${addr.port}`,
    oopUrl,
    close: async () => {
      clearInterval(interval);
      for (const c of sseClients) c.end();
      sseClients.clear();
      await Promise.all([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => oopServer.close(() => r())),
      ]);
    },
  };
}
