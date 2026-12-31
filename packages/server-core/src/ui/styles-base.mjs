// Base tokens, layout shell, topbar, controls, KPI cards, and member ledger styles.

export const STYLES_BASE = `  :root {
    --primary: #f54e00;
    --primary-active: #d04200;
    --primary-soft: rgba(245, 78, 0, 0.11);
    --on-primary: #ffffff;
    --canvas: #f7f7f4;
    --canvas-soft: #fafaf7;
    --surface-card: #ffffff;
    --surface-strong: #e6e5e0;
    --hairline: #e6e5e0;
    --hairline-soft: #efeee8;
    --hairline-strong: #cfcdc4;
    --ink: #26251e;
    --body: #5a5852;
    --muted: #807d72;
    --muted-soft: #a09c92;
    --hover: rgba(38, 37, 30, 0.045);
    --tl-thinking: #dfa88f;
    --tl-grep: #9fc9a2;
    --tl-read: #9fbbe0;
    --tl-edit: #c0a8dd;
    --tl-done: #c08532;
    --good: #1f8a65;
    --good-bg: rgba(31, 138, 101, 0.11);
    --warn: #b7791f;
    --warn-bg: rgba(192, 133, 50, 0.14);
    --danger: #cf2d56;
    --danger-bg: rgba(207, 45, 86, 0.11);
    --danger-soft: rgba(207, 45, 86, 0.12);
    --me-bg: rgba(245, 78, 0, 0.045);
    --r-xs: 4px;
    --r-sm: 6px;
    --r-md: 8px;
    --r-lg: 12px;
    --r-pill: 9999px;
    --font-sans: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Helvetica Neue", Arial, sans-serif;
    --font-mono: "JetBrains Mono", "SFMono-Regular", ui-monospace, Menlo, Consolas, monospace;
  }

  [data-theme="dark"] {
    --primary: #f54e00;
    --primary-active: #ff641f;
    --primary-soft: rgba(245, 78, 0, 0.18);
    --on-primary: #ffffff;
    --canvas: #141413;
    --canvas-soft: #1a1917;
    --surface-card: #1f1e1b;
    --surface-strong: #2b2a26;
    --hairline: #2d2c28;
    --hairline-soft: #252420;
    --hairline-strong: #3e3c36;
    --ink: #efefe9;
    --body: #b6b3a8;
    --muted: #8a877d;
    --muted-soft: #625f57;
    --hover: rgba(255, 255, 255, 0.045);
    --good: #34b385;
    --good-bg: rgba(52, 179, 133, 0.15);
    --warn: #e09f3e;
    --warn-bg: rgba(224, 159, 62, 0.16);
    --danger: #f05277;
    --danger-bg: rgba(240, 82, 119, 0.16);
    --danger-soft: rgba(240, 82, 119, 0.18);
    --me-bg: rgba(245, 78, 0, 0.09);
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; }
  html { -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }
  body {
    background: var(--canvas);
    color: var(--ink);
    font-family: var(--font-sans);
    font-size: 13.5px;
    line-height: 1.45;
    display: flex;
    flex-direction: column;
  }
  a { color: var(--ink); text-decoration: underline; text-underline-offset: 3px; }
  a:hover { color: var(--primary); }
  button, input, select { font: inherit; color: inherit; }
  button:focus-visible, input:focus-visible, select:focus-visible {
    outline: 1.5px solid var(--primary);
    outline-offset: 1px;
  }
  .num, .mono {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }

  /* Single Unified 52px Cursor Console Header (No duplicate H1, no fake breadcrumb) */
  .topbar {
    min-height: 52px;
    flex-shrink: 0;
    background: var(--canvas);
    border-bottom: 1px solid var(--hairline);
    padding: 6px 18px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
  }
  .brand-cluster {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex-wrap: wrap;
    row-gap: 4px;
  }
  .brand-mark {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .brand-mark svg {
    width: 24px;
    height: 24px;
    display: block;
  }
  .brand-title {
    font-size: 15px;
    font-weight: 500;
    letter-spacing: -0.015em;
    line-height: 1.25;
    color: var(--ink);
    white-space: nowrap;
  }
  .version-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 22px;
    padding: 0 7px;
    border-radius: var(--r-pill);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 500;
    color: var(--body);
    line-height: 1;
    white-space: nowrap;
    flex-shrink: 0;
    cursor: pointer;
    transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
  }
  .version-pill:hover {
    border-color: var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
  }
  .version-pill.has-update {
    gap: 5px;
    padding: 0 8px;
    background: var(--primary-soft);
    border-color: color-mix(in srgb, var(--primary) 34%, var(--hairline));
    color: var(--primary);
    font-weight: 600;
  }
  .version-pill.has-update:hover {
    background: color-mix(in srgb, var(--primary) 18%, var(--surface-card));
    border-color: var(--primary);
    color: var(--primary);
  }
  .ver-update-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--primary);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 24%, transparent);
    flex-shrink: 0;
  }
  .ver-up-arr { display: none; }
  .sidebar-ver {
    display: block;
    width: 100%;
    background: transparent;
    border: 1px solid transparent;
    border-radius: var(--r-sm);
    padding: 4px 6px;
    font-size: 11px;
    color: var(--muted);
    text-align: center;
    margin-top: 8px;
    cursor: pointer;
    transition: color .14s ease, background .14s ease, border-color .14s ease;
  }
  .sidebar-ver:hover {
    color: var(--ink);
    background: var(--hover);
  }
  .sidebar-ver.has-update {
    color: var(--primary);
    background: var(--primary-soft);
    border-color: color-mix(in srgb, var(--primary) 32%, var(--hairline));
    font-weight: 600;
  }
  .sync-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 5px 0 9px;
    border-radius: var(--r-pill);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1;
    color: var(--muted);
    white-space: nowrap;
  }
  .sync-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--good);
    flex-shrink: 0;
    transition: background 0.15s ease, opacity 0.15s ease, transform 0.15s ease;
  }
  .sync-dot.paused {
    background: var(--muted);
    opacity: 0.6;
  }
  .sync-dot.fetching {
    background: var(--primary);
    animation: agf-dot-pulse 0.9s ease-in-out infinite;
  }
  .sync-dot.error {
    background: var(--warn);
  }
  @keyframes agf-dot-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.82); }
  }
  .sync-sep {
    opacity: 0.45;
    user-select: none;
  }

  /* Unified Custom Select & Popover Menu (matches .range-popover aesthetic) */
  .cselect-native {
    position: absolute !important;
    opacity: 0 !important;
    pointer-events: none !important;
    width: 0 !important;
    height: 0 !important;
    margin: 0 !important;
    padding: 0 !important;
    border: 0 !important;
  }
  .cselect-trigger {
    width: 100%;
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 34px;
    padding: 6px 10px;
    border-radius: var(--r-md);
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
    font-family: inherit;
    font-size: 13px;
    line-height: 1.35;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
  }
  .cselect-trigger:hover {
    border-color: var(--muted);
    background: var(--canvas-soft);
  }
  .cselect-trigger:focus-visible,
  .cselect-trigger.open {
    outline: none;
    border-color: var(--primary);
    box-shadow: 0 0 0 3px var(--primary-soft);
  }
  .cselect-trigger.is-compact {
    width: auto;
    min-height: 20px;
    padding: 1px 5px;
    gap: 3px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--body);
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.2;
    box-shadow: none;
  }
  .cselect-trigger.is-compact:hover,
  .cselect-trigger.is-compact.open,
  .cselect-trigger.is-compact:focus-visible {
    background: var(--hover);
    color: var(--ink);
    border-color: transparent;
    box-shadow: none;
  }
  .cselect-label {
    white-space: normal;
    word-break: break-word;
    line-height: 1.35;
    flex: 1;
    min-width: 0;
  }
  .cselect-trigger.is-compact .cselect-label {
    white-space: nowrap;
    line-height: 1.2;
  }
  .cselect-chev {
    flex-shrink: 0;
    color: var(--muted);
    transition: transform 0.16s ease, color 0.15s ease;
  }
  .cselect-trigger.open .cselect-chev {
    transform: rotate(180deg);
    color: var(--ink);
  }
  .cselect-menu {
    display: none;
    position: fixed;
    top: 0;
    left: 0;
    z-index: 2600;
    padding: 4px;
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    border-radius: var(--r-lg);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.11), 0 2px 6px rgba(0, 0, 0, 0.05);
    max-height: 268px;
    max-width: calc(100vw - 16px);
    overflow-y: auto;
  }
  [data-theme="dark"] .cselect-menu {
    box-shadow: 0 16px 38px rgba(0, 0, 0, 0.48);
  }
  .cselect-menu.open {
    display: block;
    animation: agf-pane-in 0.13s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .cselect-opt {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 7px 9px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: var(--body);
    font-family: inherit;
    font-size: 12.5px;
    line-height: 1.35;
    text-align: left;
    cursor: pointer;
    transition: background 0.1s ease, color 0.1s ease;
  }
  .cselect-menu.is-compact .cselect-opt {
    font-family: var(--font-mono);
    font-size: 11.5px;
    padding: 5px 8px;
  }
  .cselect-opt:hover,
  .cselect-opt.is-focused {
    background: var(--hover);
    color: var(--ink);
  }
  .cselect-opt.is-selected {
    background: var(--primary-soft);
    color: var(--ink);
    font-weight: 500;
  }
  .cselect-opt-text {
    white-space: normal;
    word-break: break-word;
    flex: 1;
    min-width: 0;
  }
  .cselect-check {
    flex-shrink: 0;
    color: var(--primary);
    opacity: 0;
  }
  .cselect-opt.is-selected .cselect-check {
    opacity: 1;
  }

  /* Searchable Version Selector Combobox */
  .ver-combo {
    position: relative;
    display: flex;
    align-items: center;
  }
  .field .ver-combo-input {
    padding-right: 60px;
  }
  .ver-combo-actions {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }
  .ver-combo-btn {
    width: 24px;
    height: 24px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
    transition: background 0.12s ease, color 0.12s ease;
  }
  .ver-combo-btn:hover {
    background: var(--hover);
    color: var(--ink);
  }
  .ver-combo.open .ver-combo-toggle .cselect-chev {
    transform: rotate(180deg);
    color: var(--ink);
  }
  .ver-combo-hint {
    margin-top: 5px;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--muted);
  }
  .ver-combo-hint.is-latest {
    color: var(--good);
  }
  .ver-combo-hint.is-error {
    color: var(--danger);
  }
  .ver-combo-menu {
    max-height: 296px;
  }
  .ver-combo-menu .ver-opt-group {
    padding: 6px 9px 3px;
    font-size: 10.5px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--muted);
    user-select: none;
  }
  .ver-combo-menu .ver-opt-main {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
    flex: 1;
  }
  .ver-combo-menu .ver-opt-title {
    color: var(--ink);
    font-weight: 500;
  }
  .ver-combo-menu .ver-opt-sub {
    font-size: 11.5px;
    color: var(--muted);
  }
  .ver-combo-menu .ver-opt-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    line-height: 1.4;
    font-weight: 500;
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    color: var(--muted);
  }
  .ver-combo-menu .ver-opt-badge.is-latest {
    background: rgba(31, 138, 101, 0.12);
    border-color: rgba(31, 138, 101, 0.28);
    color: var(--good);
  }
  .ver-combo-menu .ver-opt-badge.is-dev {
    background: var(--primary-soft);
    border-color: transparent;
    color: var(--primary);
  }
  .ver-combo-menu .ver-opt-empty {
    padding: 10px 10px;
    font-size: 12px;
    color: var(--muted);
    text-align: center;
  }

  /* Unified Custom Confirm Dialog */
  .confirm-overlay {
    display: none;
    position: fixed;
    inset: 0;
    z-index: 2550;
    background: rgba(38, 37, 30, 0.32);
    backdrop-filter: blur(4px);
    -webkit-backdrop-filter: blur(4px);
    align-items: center;
    justify-content: center;
    padding: 16px;
  }
  [data-theme="dark"] .confirm-overlay {
    background: rgba(0, 0, 0, 0.55);
  }
  .confirm-overlay.open {
    display: flex;
    animation: agf-fade-in 0.14s ease;
  }
  .confirm-card {
    width: 100%;
    max-width: 392px;
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    border-radius: var(--r-lg);
    padding: 18px 20px 16px;
    box-shadow: 0 20px 48px rgba(0, 0, 0, 0.16), 0 2px 8px rgba(0, 0, 0, 0.06);
    animation: agf-pane-in 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  }
  [data-theme="dark"] .confirm-card {
    box-shadow: 0 24px 56px rgba(0, 0, 0, 0.56);
  }
  .confirm-head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .confirm-head > div:last-child {
    min-width: 0;
    flex: 1;
  }
  .confirm-ico {
    width: 30px;
    height: 30px;
    border-radius: 8px;
    display: grid;
    place-items: center;
    flex-shrink: 0;
    background: var(--danger-soft);
    color: var(--danger);
  }
  .confirm-title {
    font-size: 14.5px;
    font-weight: 600;
    color: var(--ink);
    line-height: 1.35;
  }
  .confirm-msg {
    margin-top: 4px;
    font-size: 12.5px;
    color: var(--body);
    line-height: 1.55;
  }
  .confirm-opt {
    margin-top: 10px;
    padding: 8px 10px;
    border-radius: var(--r-sm);
    border: 1px solid var(--hairline);
    background: var(--canvas-soft);
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    line-height: 1.45;
    color: var(--ink);
    cursor: pointer;
    user-select: none;
  }
  .confirm-opt input[type="checkbox"] {
    margin-top: 2px;
    flex-shrink: 0;
    accent-color: var(--danger);
    cursor: pointer;
  }
  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }
  @keyframes agf-fade-in { from { opacity: 0; } to { opacity: 1; } }
  .icon-refresh {
    display: inline-grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border: none;
    background: transparent;
    color: var(--muted);
    border-radius: 4px;
    cursor: pointer;
  }
  .icon-refresh:hover { color: var(--ink); background: var(--hover); }
  .icon-refresh.spinning svg { animation: agf-spin 0.6s linear infinite; }
  @keyframes agf-spin { to { transform: rotate(360deg); } }

  /* Center Segmented Controls in Header */
  .header-controls {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .seg-group {
    display: inline-flex;
    align-items: center;
    height: 30px;
    max-width: 100%;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
    padding: 2px;
    border-radius: var(--r-md);
    background: var(--surface-strong);
    gap: 1px;
  }
  .seg-group::-webkit-scrollbar { display: none; }
  .seg-group button {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 100%;
    flex-shrink: 0;
    border: none;
    background: transparent;
    color: var(--body);
    font-size: 12.5px;
    font-weight: 500;
    padding: 0 10px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
    line-height: 1;
    transition: background-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
  }
  .seg-group button[hidden] { display: none; }
  .panel-head .seg-group {
    height: 26px;
    margin-left: auto;
  }
  .panel-head .seg-group button {
    padding: 0 8px;
    font-size: 11.5px;
  }
  .seg-group button:hover { color: var(--ink); }
  .seg-group button.active {
    background: var(--surface-card);
    color: var(--ink);
    box-shadow: 0 0 0 1px var(--hairline);
  }
  .seg-group button.is-tab-loading::after,
  .range-trigger.is-tab-loading .range-chev {
    display: none;
  }
  .seg-group button.is-tab-loading::after {
    display: inline-block;
    content: "";
    width: 9px;
    height: 9px;
    border-radius: 50%;
    border: 1.5px solid var(--hairline-strong);
    border-top-color: var(--primary);
    animation: agf-spin 0.65s linear infinite;
    flex-shrink: 0;
  }
  .range-picker {
    position: relative;
    display: inline-flex;
  }
  .range-trigger {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 10px;
    border-radius: var(--r-md);
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    line-height: 1;
    transition: border-color 0.16s ease, background-color 0.16s ease, box-shadow 0.16s ease;
  }
  .range-trigger:hover {
    background: var(--canvas-soft);
    border-color: var(--muted);
  }
  .range-picker.open .range-trigger {
    border-color: var(--primary);
    box-shadow: 0 0 0 2px rgba(245, 78, 0, 0.12);
  }
  .range-ico { color: var(--muted); flex-shrink: 0; }
  .range-picker.open .range-ico { color: var(--primary); }
  .range-dates {
    font-size: 11.5px;
    color: var(--muted);
    font-weight: 400;
  }
  .range-dates:empty { display: none; }
  .range-dates::before { content: "· "; opacity: 0.7; }
  .range-dates.split-cycle { white-space: pre; text-align: left; font-size: 10.5px; line-height: 12px; }
  .range-dates.split-cycle::before { content: none; }
  .range-chev {
    color: var(--muted);
    flex-shrink: 0;
    margin-left: auto;
    transition: transform 0.16s ease;
  }
  .range-picker.open .range-chev { transform: rotate(180deg); color: var(--ink); }
  .range-trigger.is-tab-loading::after {
    content: "";
    width: 10px;
    height: 10px;
    border-radius: 50%;
    border: 1.5px solid var(--hairline-strong);
    border-top-color: var(--primary);
    animation: agf-spin 0.65s linear infinite;
    flex-shrink: 0;
    margin-left: auto;
  }
  .range-popover {
    display: none;
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 180;
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    border-radius: var(--r-lg);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.11), 0 2px 6px rgba(0, 0, 0, 0.05);
    width: 416px;
    max-width: calc(100vw - 24px);
    overflow: hidden;
  }
  [data-theme="dark"] .range-popover {
    box-shadow: 0 16px 38px rgba(0, 0, 0, 0.45);
  }
  .range-picker.open .range-popover {
    display: flex;
    animation: agf-pane-in 0.15s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .range-presets {
    width: 124px;
    flex-shrink: 0;
    padding: 10px 8px;
    background: var(--canvas-soft);
    border-right: 1px solid var(--hairline);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .range-presets-title {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--muted);
    padding: 2px 8px 6px;
    letter-spacing: 0.02em;
  }
  .range-presets button {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    border: none;
    background: transparent;
    color: var(--body);
    font-size: 12.5px;
    font-weight: 500;
    padding: 6px 8px;
    border-radius: 6px;
    cursor: pointer;
    text-align: left;
    transition: background-color 0.13s ease, color 0.13s ease;
  }
  .range-presets button:hover {
    background: var(--hover);
    color: var(--ink);
  }
  .range-presets button.active {
    background: var(--surface-card);
    color: var(--primary);
    box-shadow: 0 0 0 1px var(--hairline);
  }
  .range-cal {
    flex: 1;
    padding: 11px 12px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .cal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .cal-month-title {
    flex: 1;
    text-align: center;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .cal-nav-btn {
    width: 24px;
    height: 24px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--hairline);
    background: var(--surface-card);
    color: var(--body);
    border-radius: 6px;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    padding: 0 0 1px;
  }
  .cal-nav-btn:hover { background: var(--hover); color: var(--ink); }
  .cal-nav-btn:disabled { opacity: 0.35; cursor: not-allowed; }
  .cal-weekdays, .cal-days {
    display: grid;
    grid-template-columns: repeat(7, 1fr);
    gap: 2px;
  }
  .cal-weekdays span {
    text-align: center;
    font-size: 10.5px;
    color: var(--muted);
    padding: 2px 0;
  }
  .cal-day {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 28px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--ink);
    font-size: 12px;
    font-family: var(--font-mono);
    line-height: 1;
    border-radius: 6px;
    cursor: pointer;
    position: relative;
    transition: background-color 0.1s ease, color 0.1s ease;
  }
  .cal-day:hover:not(:disabled):not(.edge) {
    background: var(--hover);
  }
  .cal-day.other-month { color: var(--muted); opacity: 0.45; }
  .cal-day:disabled { opacity: 0.28; cursor: not-allowed; }
  .cal-day.is-today:not(.edge)::after {
    content: "";
    position: absolute;
    bottom: 2px;
    left: 50%;
    transform: translateX(-50%);
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--primary);
  }
  .cal-day.in-range {
    background: rgba(245, 78, 0, 0.12);
    color: var(--ink);
    border-radius: 3px;
  }
  .cal-day.edge {
    background: var(--primary);
    color: #fff;
    font-weight: 600;
    border-radius: 6px;
  }
  .cal-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--hairline);
  }
  .cal-foot .btn { flex-shrink: 0; }
  .cal-summary {
    font-size: 11px;
    line-height: 1.35;
    color: var(--muted);
    white-space: normal;
    min-width: 0;
    flex: 1;
  }
  .delta-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: var(--r-pill);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.2;
    white-space: nowrap;
    background: var(--surface-strong);
    color: var(--body);
  }
  .delta-badge.up { background: rgba(245, 78, 0, 0.11); color: #b93d00; }
  .delta-badge.down { background: var(--good-bg); color: var(--good); }
  [data-theme="dark"] .delta-badge.up { color: #ff8c57; }
  .empty-quick-btn {
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
    font-size: 11px;
    font-weight: 500;
    padding: 2px 9px;
    border-radius: var(--r-pill);
    cursor: pointer;
    transition: background-color 0.14s ease, border-color 0.14s ease;
  }
  .empty-quick-btn:hover { background: var(--hover); border-color: var(--primary); color: var(--primary); }
  .focus-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: var(--r-pill);
    background: rgba(245, 78, 0, 0.1);
    color: var(--primary);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    border: 1px solid rgba(245, 78, 0, 0.25);
    white-space: nowrap;
  }
  .focus-chip:hover { background: rgba(245, 78, 0, 0.16); }
  .model-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px 8px;
    flex-wrap: wrap;
    font-size: 10.5px;
    color: var(--muted);
    margin-top: 2px;
  }
  .adv-details {
    margin: 14px 0 4px;
    border: 1px solid var(--hairline);
    border-radius: var(--r-lg);
    background: var(--canvas-soft);
    overflow: hidden;
  }
  .adv-details > summary {
    padding: 11px 14px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
    cursor: pointer;
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    user-select: none;
    transition: background 0.12s ease;
  }
  .adv-details > summary:hover {
    background: var(--hover);
  }
  .adv-details > summary::-webkit-details-marker { display: none; }
  .adv-details > summary::after {
    content: "";
    width: 6.5px;
    height: 6.5px;
    flex-shrink: 0;
    border-right: 1.6px solid var(--muted);
    border-bottom: 1.6px solid var(--muted);
    transform: rotate(45deg);
    margin-top: -3px;
    transition: transform 0.16s ease, border-color 0.15s ease;
  }
  .adv-details[open] > summary::after {
    transform: rotate(-135deg);
    margin-top: 2px;
    border-color: var(--ink);
  }
  .adv-details-body {
    padding: 12px 14px 14px;
    border-top: 1px solid var(--hairline);
    background: var(--surface-card);
  }
  .pricing-editor {
    display: none;
    margin-bottom: 12px;
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    background: var(--surface-card);
    padding: 10px 12px;
  }
  .pricing-editor.pricing-editor-embedded {
    margin-bottom: 0;
    border: none;
    border-top: 1px solid var(--hairline-soft);
    border-radius: 0;
    background: var(--canvas-soft);
    padding: 11px 14px 13px;
  }
  .pricing-editor.open { display: block; animation: agf-pane-in 0.16s ease; }

  /* Structured Rules Panel, Tactile Switches & Policy Selector */
  .rules-note-bar {
    margin-bottom: 14px;
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    overflow: hidden;
  }
  .rules-note-bar > summary {
    padding: 8px 12px;
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    cursor: pointer;
    user-select: none;
    font-size: 12px;
    color: var(--body);
    transition: background 0.12s ease;
  }
  .rules-note-bar > summary:hover {
    background: var(--hover);
  }
  .rules-note-bar > summary::-webkit-details-marker { display: none; }
  .rules-note-summary-main {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex: 1;
    min-width: 0;
  }
  .rules-note-ico {
    flex-shrink: 0;
    color: var(--muted);
  }
  .rules-note-toggle {
    flex-shrink: 0;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .rules-note-toggle::after {
    content: "";
    width: 5px;
    height: 5px;
    border-right: 1.4px solid currentColor;
    border-bottom: 1.4px solid currentColor;
    transform: rotate(45deg);
    margin-top: -2px;
    transition: transform 0.15s ease;
  }
  .rules-note-bar[open] .rules-note-toggle::after {
    transform: rotate(-135deg);
    margin-top: 2px;
  }
  .rules-note-body {
    padding: 9px 12px 11px;
    border-top: 1px solid var(--hairline-soft);
    font-size: 12px;
    line-height: 1.55;
    color: var(--body);
    background: var(--surface-card);
  }

  .settings-section {
    margin-bottom: 15px;
  }
  .settings-section-head {
    font-size: 12px;
    font-weight: 600;
    color: var(--body);
    margin: 0 0 7px 2px;
    line-height: 1.35;
  }
  .settings-group {
    border: 1px solid var(--hairline);
    border-radius: var(--r-lg);
    background: var(--canvas-soft);
    padding: 13px 14px;
  }
  .settings-group.settings-group-list {
    padding: 0;
    overflow: hidden;
  }
  .settings-grid-general {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 156px;
    gap: 12px;
    align-items: start;
  }
  .input-unit-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }
  .field .input-unit-wrap input {
    padding-right: 36px;
  }
  .input-unit {
    position: absolute;
    right: 10px;
    font-size: 11.5px;
    color: var(--muted);
    pointer-events: none;
    user-select: none;
  }
  .settings-inline-hint {
    margin-top: 8px;
    font-size: 11.5px;
    line-height: 1.5;
    color: var(--muted);
  }

  .policy-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px;
  }
  .policy-card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    text-align: left;
    padding: 10px 11px;
    border-radius: var(--r-md);
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--body);
    cursor: pointer;
    transition: border-color 0.14s ease, background 0.14s ease, box-shadow 0.14s ease;
  }
  .policy-card:hover {
    border-color: var(--muted);
    color: var(--ink);
  }
  .policy-card.is-active {
    border-color: var(--primary);
    background: var(--primary-soft);
    color: var(--ink);
    box-shadow: inset 0 0 0 0.5px var(--primary);
  }
  .policy-card-head {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
  }
  .policy-card-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
    line-height: 1.3;
  }
  .policy-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    height: 16px;
    border-radius: var(--r-pill);
    font-size: 10px;
    font-weight: 600;
    background: var(--good-bg);
    color: var(--good);
  }
  .policy-radio-dot {
    margin-left: auto;
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    border-radius: 50%;
    border: 1.5px solid var(--hairline-strong);
    background: var(--surface-card);
    position: relative;
    transition: border-color 0.14s ease, background 0.14s ease;
  }
  .policy-card.is-active .policy-radio-dot {
    border-color: var(--primary);
    background: var(--primary);
  }
  .policy-card.is-active .policy-radio-dot::after {
    content: "";
    position: absolute;
    inset: 3px;
    border-radius: 50%;
    background: var(--on-primary);
  }
  .policy-card-desc {
    font-size: 11.5px;
    line-height: 1.4;
    color: var(--muted);
  }
  .policy-card.is-active .policy-card-desc {
    color: var(--body);
  }

  .setting-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 12px 14px;
    background: var(--surface-card);
  }
  .setting-row + .setting-row {
    border-top: 1px solid var(--hairline-soft);
  }
  .setting-row-copy {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .setting-row-title {
    font-size: 13px;
    font-weight: 500;
    color: var(--ink);
    line-height: 1.35;
  }
  .setting-row-desc {
    font-size: 11.5px;
    color: var(--muted);
    line-height: 1.45;
  }
  .setting-row-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    flex-shrink: 0;
  }
  .inline-preview {
    font-size: 11px;
    padding: 1px 5px;
    border-radius: var(--r-xs);
    background: var(--canvas);
    border: 1px solid var(--hairline);
    color: var(--body);
  }
  .setting-switch-row {
    cursor: pointer;
    user-select: none;
    transition: background 0.12s ease;
  }
  .setting-switch-row:hover {
    background: var(--canvas-soft);
  }

  .agf-switch {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .agf-switch-input {
    position: absolute;
    opacity: 0;
    width: 38px;
    height: 22px;
    margin: 0;
    cursor: pointer;
  }
  .agf-switch-track {
    width: 38px;
    height: 22px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    border: 1px solid var(--hairline-strong);
    position: relative;
    transition: background 0.18s ease, border-color 0.18s ease;
  }
  .agf-switch-thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 2.5px rgba(0, 0, 0, 0.22);
    transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .agf-switch-input:checked + .agf-switch-track {
    background: var(--primary);
    border-color: var(--primary);
  }
  .agf-switch-input:checked + .agf-switch-track .agf-switch-thumb {
    transform: translateX(16px);
  }
  .agf-switch-input:focus-visible + .agf-switch-track {
    box-shadow: 0 0 0 2px var(--surface-card), 0 0 0 4px var(--primary);
  }

  .seg-pick {
    display: inline-flex;
    align-items: center;
    padding: 2px;
    border-radius: var(--r-md);
    background: var(--canvas);
    border: 1px solid var(--hairline);
    flex-shrink: 0;
  }
  .seg-pick-btn {
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    font-weight: 500;
    padding: 5px 11px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
  }
  .seg-pick-btn:hover {
    color: var(--ink);
  }
  .seg-pick-btn.is-active {
    background: var(--surface-card);
    border-color: var(--hairline);
    color: var(--ink);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
  }
  [data-theme="dark"] .seg-pick-btn.is-active {
    border-color: var(--hairline-strong);
    box-shadow: none;
  }

  .rules-save-bar {
    position: sticky;
    bottom: -28px;
    z-index: 4;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin: 16px -22px -28px;
    padding: 12px 22px;
    background: var(--surface-card);
    border-top: 1px solid var(--hairline);
    box-shadow: 0 -4px 14px rgba(38, 37, 30, 0.03);
  }
  [data-theme="dark"] .rules-save-bar {
    box-shadow: 0 -6px 16px rgba(0, 0, 0, 0.24);
  }
  .pricing-list {
    max-height: 220px;
    overflow-y: auto;
    margin-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .pricing-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    font-size: 11.5px;
  }
  .pricing-edit-inline {
    display: grid;
    grid-template-columns: 1fr 1fr 1fr 0.85fr auto;
    gap: 5px;
    margin-top: 6px;
    align-items: center;
  }
  @media (max-width: 560px) {
    .pricing-edit-inline {
      grid-template-columns: 1fr 1fr;
    }
  }
  .pricing-edit-inline input {
    height: 27px;
    padding: 0 7px;
    font-size: 11.5px;
    border-radius: 5px;
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
    font-family: var(--font-mono);
    width: 100%;
  }
  .admin-dev-list {
    margin-top: 8px;
    padding-top: 7px;
    border-top: 1px dashed var(--hairline);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .admin-dev-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 10px;
    flex-wrap: wrap;
    font-size: 11px;
    line-height: 1.4;
    color: var(--body);
    padding: 4px 7px;
    border-radius: 5px;
    background: var(--canvas-soft);
  }
  .device-activity {
    flex: 0 0 auto;
    width: 100%;
    min-width: 0;
    color: var(--muted);
    font: 11px/1.5 var(--font-sans, system-ui);
    overflow-wrap: anywhere;
  }
  .device-activity summary { cursor: pointer; color: var(--ink); padding: 3px 0; }
  .device-activity dl { display: grid; gap: 3px 18px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr)); margin: 5px 0; }
  .device-activity dl div { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 3px; }
  .device-activity dd { color: var(--body); font-family: var(--font-mono); margin: 0; }
  .device-activity p { margin: 4px 0; }
  .admin-dev-ip {
    color: var(--ink);
    font-weight: 500;
  }
  .admin-dev-meta {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    margin-left: auto;
  }
  .admin-dev-del {
    border: 1px solid transparent;
    background: transparent;
    color: var(--danger);
    font-family: var(--font-sans);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.3;
    padding: 2px 6px;
    border-radius: 4px;
    cursor: pointer;
    transition: background-color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
  }
  .admin-dev-del:hover:not(:disabled) {
    background: var(--danger-soft);
    border-color: color-mix(in srgb, var(--danger) 28%, transparent);
  }
  .admin-dev-del:focus-visible {
    outline: 2px solid var(--danger);
    outline-offset: 1px;
  }
  .admin-dev-del:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .audit-diag-box {
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    padding: 10px 12px;
    margin-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .audit-diag-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
  }
  .audit-pool-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .audit-pool-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    border-radius: 6px;
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-size: 11px;
    color: var(--body);
  }
  .audit-pool-chip.is-gap {
    border-color: var(--warn);
    color: var(--warn);
  }
  .audit-member-grid {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .audit-member-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-size: 11.5px;
  }
  .audit-member-row.is-suspect {
    border-color: var(--warn);
  }

  .header-actions {
    position: fixed;
    right: 14px;
    bottom: calc(14px + env(safe-area-inset-bottom, 0px));
    z-index: 45;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    opacity: 0.78;
    transition: opacity 0.16s ease, transform 0.16s ease;
  }
  .header-actions:hover,
  .header-actions:focus-within {
    opacity: 1;
  }
  .dock-group {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    padding: 5px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--surface-card) 72%, transparent);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    border: 1px solid color-mix(in srgb, var(--hairline-strong) 78%, transparent);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08), 0 2px 6px rgba(0, 0, 0, 0.04);
    transition: background-color 0.16s ease, box-shadow 0.16s ease;
  }
  .header-actions:hover .dock-group,
  .header-actions:focus-within .dock-group {
    background: color-mix(in srgb, var(--surface-card) 92%, transparent);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.12), 0 2px 8px rgba(0, 0, 0, 0.06);
  }
  [data-theme="dark"] .dock-group {
    background: color-mix(in srgb, var(--surface-card) 74%, transparent);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.44), 0 2px 8px rgba(0, 0, 0, 0.24);
  }
  [data-theme="dark"] .header-actions:hover .dock-group,
  [data-theme="dark"] .header-actions:focus-within .dock-group {
    background: color-mix(in srgb, var(--surface-card) 94%, transparent);
  }
  body.modal-open .header-actions {
    opacity: 0;
    pointer-events: none;
    transform: translateX(6px);
  }
  .topbar .btn { height: 30px; }
  .btn-icon { width: 28px; height: 28px; padding: 0; }

  /* Cursor Buttons (8px radius, hairline-only, single Cursor Orange primary) */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 32px;
    padding: 0 12px;
    border-radius: var(--r-md);
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    line-height: 1;
  }
  .btn:hover { background: var(--canvas-soft); border-color: var(--muted); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; pointer-events: none; }
  .btn-primary {
    background: var(--primary);
    border-color: var(--primary);
    color: var(--on-primary);
  }
  .btn-primary:hover { background: var(--primary-active); border-color: var(--primary-active); }
  .btn-ink {
    background: var(--ink);
    border-color: var(--ink);
    color: var(--canvas);
  }
  .btn-ink:hover { opacity: 0.88; }
  .btn-ghost {
    background: transparent;
    border-color: transparent;
    color: var(--body);
    padding: 0 8px;
  }
  .btn-ghost:hover { background: var(--hover); color: var(--ink); border-color: transparent; }
  .btn-sm { height: 27px; padding: 0 9px; font-size: 12px; border-radius: var(--r-sm); }
  .btn-danger {
    background: transparent;
    border-color: transparent;
    color: var(--danger);
  }
  .btn-danger:hover { background: var(--danger-bg); border-color: transparent; }

  .header-actions .dock-btn {
    position: relative;
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: var(--r-md);
    color: var(--muted);
    background: transparent;
    border: 1px solid transparent;
    flex-shrink: 0;
    transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease, transform 0.14s ease, box-shadow 0.14s ease;
  }
  .header-actions .dock-btn:hover {
    color: var(--ink);
    background: var(--hover);
    border-color: transparent;
  }
  .header-actions .dock-btn-primary {
    width: 46px;
    height: 46px;
    border-radius: 12px;
    color: var(--on-primary);
    background: var(--primary);
    border: 1px solid var(--primary);
    box-shadow: 0 8px 20px color-mix(in srgb, var(--primary) 34%, transparent), 0 2px 6px rgba(0, 0, 0, 0.08);
  }
  .header-actions .dock-btn-primary:hover {
    color: var(--on-primary);
    background: var(--primary-active);
    border-color: var(--primary-active);
    transform: translateY(-1px);
  }
  .header-actions .dock-btn[data-tip]::after {
    content: attr(data-tip);
    position: absolute;
    right: calc(100% + 9px);
    top: 50%;
    transform: translate(4px, -50%);
    padding: 4px 8px;
    border-radius: var(--r-sm);
    background: var(--ink);
    color: var(--canvas);
    font-family: var(--font-sans);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.12s ease, transform 0.12s ease;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.18);
  }
  .header-actions .dock-btn[data-tip]:hover::after,
  .header-actions .dock-btn[data-tip]:focus-visible::after {
    opacity: 1;
    transform: translate(0, -50%);
  }
  @media (hover: none) {
    .header-actions .dock-btn[data-tip]::after { display: none; }
  }
  .header-actions .dock-btn.is-active {
    background: var(--ink);
    color: var(--surface-card);
  }
  .header-actions .dock-btn.is-active:hover {
    background: var(--ink);
    color: var(--surface-card);
    opacity: 0.92;
  }

  /* Clean Mode (清爽模式): hide configured modules and ALL small explanatory text */
  html[data-clean-mode="on"][data-cm-any-kpi="hide"] .kpi-grid { display: none; }
  html[data-clean-mode="on"] .kpi-grid {
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  }
  html[data-clean-mode="on"][data-cm-kpi-master="hide"] [data-cm="kpiMaster"] { display: none; }
  html[data-clean-mode="on"][data-cm-kpi-total="hide"] [data-cm="kpiTotal"] { display: none; }
  html[data-clean-mode="on"][data-cm-kpi-quota="hide"] [data-cm="kpiQuota"] { display: none; }
  html[data-clean-mode="on"][data-cm-kpi-cache="hide"] [data-cm="kpiCache"] { display: none; }
  html[data-clean-mode="on"][data-cm-ribbon="hide"] #ribbonStrip { display: none; }
  html[data-clean-mode="on"][data-cm-chart="hide"] [data-cm="chart"] { display: none; }
  html[data-clean-mode="on"][data-cm-models="hide"] [data-cm="models"] { display: none; }
  html[data-clean-mode="on"][data-cm-kpi-quota="hide"][data-cm-kpi-cache="hide"] .telemetry-kpi-row { display: none; }
  html[data-clean-mode="on"][data-cm-kpi-quota="hide"] .telemetry-kpi-row,
  html[data-clean-mode="on"][data-cm-kpi-cache="hide"] .telemetry-kpi-row {
    grid-template-columns: minmax(0, 1fr);
  }
  html[data-clean-mode="on"][data-cm-chart="hide"][data-cm-models="show"] .telemetry-col,
  html[data-clean-mode="on"][data-cm-chart="show"][data-cm-models="hide"] .telemetry-col {
    grid-template-rows: minmax(0, 1fr);
  }
  html[data-clean-mode="on"][data-cm-chart="hide"][data-cm-models="show"][data-cm-kpi-quota="show"] .telemetry-col,
  html[data-clean-mode="on"][data-cm-chart="hide"][data-cm-models="show"][data-cm-kpi-cache="show"] .telemetry-col,
  html[data-clean-mode="on"][data-cm-chart="show"][data-cm-models="hide"][data-cm-kpi-quota="show"] .telemetry-col,
  html[data-clean-mode="on"][data-cm-chart="show"][data-cm-models="hide"][data-cm-kpi-cache="show"] .telemetry-col {
    grid-template-rows: auto minmax(0, 1fr);
  }
  html[data-clean-mode="on"][data-cm-any-telemetry="hide"] .telemetry-col { display: none; }
  html[data-clean-mode="on"][data-cm-any-telemetry="hide"] .workspace-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  html[data-clean-mode="on"][data-cm-banners="hide"] #coverageBanner { display: none !important; }
  html[data-clean-mode="on"][data-cm-footer="hide"] [data-cm="footer"] { display: none; }

  /* Hide small helper descriptions / captions & secondary table details in Clean Mode
     while preserving online status (.member-sub), inline master account (#kpiMasterAcct), reported share cost (td.col-share .sub-cell), and over-quota alerts (#myStatusBanner, #reconcileBanner) */
  html[data-clean-mode="on"] .kpi-sub,
  html[data-clean-mode="on"] .panel-caption,
  html[data-clean-mode="on"] .ribbon-head-note,
  html[data-clean-mode="on"] .member-dev-row,
  html[data-clean-mode="on"] th.col-tok,
  html[data-clean-mode="on"] td.col-tok,
  html[data-clean-mode="on"] .model-meta,
  html[data-clean-mode="on"] .foot > span:first-child {
    display: none !important;
  }

  /* Main Console Shell — Single-Screen 1080p Fit on Desktop */
  .shell {
    width: 100%;
    max-width: 1760px;
    margin: 0 auto;
    padding: 12px 20px 10px;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
  }
  @media (min-width: 1040px) and (min-height: 760px) {
    body { overflow: hidden; }
    .shell { overflow: hidden; }
  }

  /* Compact Single-Line Reconciliation Notice */
  .callout {
    display: none;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    border-radius: var(--r-md);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-size: 12px;
    color: var(--body);
    flex-shrink: 0;
  }
  .callout.show { display: flex; }
  #coverageBanner { position: relative; flex-direction: column; align-items: stretch; line-height: 1.5; overflow-wrap: anywhere; padding-right: 38px; }
  #coverageBanner > .callout-close {
    position: absolute; top: 5px; right: 6px; margin: 0; width: 26px; height: 26px;
    display: grid; place-items: center; padding: 0; border: none; border-radius: var(--r-xs);
    background: transparent; color: var(--body); font: inherit; cursor: pointer;
  }
  #coverageBanner > .callout-close:hover { background: var(--hover); color: var(--ink); }
  #coverageBanner > .callout-close:focus-visible { outline: 2px solid var(--primary); }
  #coverageBanner details > summary { min-height: 22px; line-height: 22px; }
  #coverageBanner summary { cursor: pointer; font-weight: 600; }
  #coverageBanner details > div { margin: 6px 0 0 14px; }
  #coverageBanner details span { display: inline-block; max-width: 100%; }
  .callout.warn-box {
    background: var(--danger-bg);
    border-color: color-mix(in srgb, var(--danger) 30%, var(--hairline));
    color: var(--ink);
  }
  .callout.amber-box {
    background: var(--warn-bg);
    border-color: color-mix(in srgb, var(--warn) 32%, var(--hairline));
    color: var(--ink);
  }
  .callout-icon { width: 14px; height: 14px; flex-shrink: 0; color: var(--good); }
  .callout.warn-box .callout-icon { color: var(--danger); }
  .callout.amber-box .callout-icon { color: var(--warn); }
  .callout-strong { font-weight: 600; color: var(--ink); }
  .callout-close {
    margin-left: auto;
    flex-shrink: 0;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: var(--r-xs);
    background: transparent;
    color: var(--muted);
    font-size: 12px;
    line-height: 1;
    display: inline-grid;
    place-items: center;
    cursor: pointer;
    transition: background-color 0.12s ease, color 0.12s ease;
  }
  .callout-close:hover {
    background: var(--hover);
    color: var(--ink);
  }
  .my-banner-text {
    flex: 1;
    min-width: 0;
    line-height: 1.45;
  }
  .my-banner-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    margin-left: auto;
  }

  /* Row 1: Aligned 2-Column Top Strip matching .workspace-grid column ratio */
  .kpi-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.94fr) minmax(304px, 1fr);
    gap: 10px;
    flex-shrink: 0;
  }
  .kpi-card {
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    border-radius: var(--r-lg);
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    justify-content: space-between;
    gap: 5px;
    width: 100%;
    min-width: 0;
  }
  .kpi-card.clickable {
    cursor: pointer;
    text-align: left;
    transition: border-color 0.12s ease;
  }
  .kpi-card.clickable:hover { border-color: var(--hairline-strong); background: var(--canvas-soft); }
  .kpi-head {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 8px;
    flex-wrap: wrap;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--muted);
  }
  .kpi-head-main {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .kpi-head-acct {
    font-size: 11px;
    font-weight: 400;
    color: var(--body);
    overflow-wrap: anywhere;
  }
  #heroPacingReset {
    font-size: 11px;
    line-height: 1.35;
    text-align: right;
    margin-left: auto;
  }
  #kpiMasterMeta {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 5px;
    margin-left: auto;
    flex-wrap: wrap;
  }
  #kpiMasterBody { width: 100%; }
  .kpi-val-row {
    display: flex;
    align-items: center;
    gap: 6px 8px;
    flex-wrap: wrap;
    min-height: 29px;
    min-width: 0;
  }
  /* Cursor signature: weight 400 editorial display numbers with negative tracking */
  .kpi-val {
    font-family: var(--font-mono);
    font-size: 25px;
    font-weight: 400;
    letter-spacing: -0.03em;
    line-height: 1.15;
    color: var(--ink);
    white-space: nowrap;
  }
  .kpi-sub {
    font-size: 11.5px;
    line-height: 1.4;
    color: var(--muted);
    white-space: normal;
    word-break: break-word;
  }

  /* Badges & Pills */
  .ntag {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 2px 8px;
    border-radius: var(--r-pill);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    line-height: 1.35;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .ntag-lock-ico {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .ntag-lock-note {
    white-space: normal;
    word-break: break-word;
  }
  .ntag-good { background: var(--good-bg); color: var(--good); }
  .ntag-warn { background: var(--warn-bg); color: var(--warn); }
  .ntag-over { background: var(--danger-bg); color: var(--danger); }
  .ntag-gray { background: var(--surface-strong); color: var(--ink); }
  .ntag-ver {
    background: var(--canvas-soft);
    color: var(--body);
    border: 1px solid var(--hairline);
    font-weight: 500;
  }
  .ntag-me { background: rgba(245, 78, 0, 0.12); color: var(--primary); }
  .ntag-role {
    color: var(--role-color, var(--ink));
    background: color-mix(in srgb, var(--role-color, var(--muted)) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--role-color, var(--muted)) 28%, transparent);
  }

  .weekly-forecast {
    flex: none;
    border: 1px solid var(--hairline);
    border-radius: var(--r-lg);
    background: var(--surface-card);
    color: var(--body);
    font-size: 12px;
    line-height: 1.5;
  }
  .weekly-forecast summary {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    padding: 8px 16px;
    gap: 5px 24px;
    list-style: none;
    cursor: pointer;
  }
  .weekly-forecast summary::-webkit-details-marker { display: none; }
  .weekly-forecast summary::after { content: ''; margin: 0 2px 3px auto; width: 6px; height: 6px;
    border-right: 1.5px solid; border-bottom: 1.5px solid; transform: rotate(45deg); }
  .weekly-forecast[open] summary::after { transform: rotate(225deg); margin: 3px 2px 0 auto; }
  .weekly-forecast strong, .week-pace b { font-weight: 600; color: var(--ink); }
  .week-pace b { margin-right: 4px; }
  .week-pace.is-early { color: var(--danger); }
  .week-data { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%, 400px),1fr)); gap: 12px; padding: 2px 12px; }
  .week-data article { background: var(--canvas-soft); border-radius: var(--r-md); padding: 10px 12px; min-width: 0; }
  .week-data dl { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%, 115px),1fr)); gap: 6px; margin: 9px 0; }
  .week-data dd { margin: 0; color: var(--ink); font: 600 13px/1.5 var(--font-mono); overflow-wrap: anywhere; }
  .week-data dt, .forecast-times, .forecast-note, .pool-budget { font-size: 11px; color: var(--muted); }
  .forecast-wait { margin: 10px 0; }
  .forecast-note { margin: 6px 16px 10px; }
  .pool-budget { margin-top: 5px; overflow-wrap: anywhere; }
  .shell:has(.weekly-forecast[open]:not([hidden])) { overflow-y: auto; }
  .weekly-forecast[open]:not([hidden]) ~ .workspace-grid { min-height: 380px; }
  .billing-list {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 205px), 1fr));
    gap: 8px; list-style: none; padding: 0; margin: 0;
  }
  #billingEstimateBody { padding: 0 14px 10px; }
  .billing-list li { padding: 9px 12px; background: var(--canvas-soft); border-radius: var(--r-md); min-width: 0; }
  .billing-row {
    display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 2px 10px;
    font-size: 11.5px; color: var(--muted); overflow-wrap: anywhere; line-height: 1.6;
  }
  .billing-row strong, .billing-row b { font-weight: 600; font-size: 13px; color: var(--ink); }
  .billing-row b { font-variant-numeric: tabular-nums; }
  .billing-row .mono { font-family: var(--font-mono); }
  .billing-note, .billing-detail { color: var(--muted); font-size: 11.5px; line-height: 1.55; }
  .billing-empty, .billing-note { margin: 8px 0 0; }
  .billing-empty { color: var(--body); font-size: 12px; margin: 6px 0 10px; }
  .billing-pending { color: var(--warn); }
  .billing-fields { display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 10px; margin-top: 14px; }
  .billing-fields .field { margin: 0; min-width: 0; }
  .billing-actions { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  .billing-actions [hidden] { display: none; }
  .billing-actions .billing-selector { margin: 0; flex: 1; min-width: min(100%, 180px); }
  .billing-history { margin-top: 24px; }
  .billing-history .msg-line { color: var(--body); line-height: 1.5; }
  .billing-total { margin: 12px 0; color: var(--body); font-size: 12px; }
  .billing-total strong { font-size: 16px; }
  .billing-alert { background: var(--warn-bg); color: var(--ink); font-size: 12px; line-height: 1.6; padding: 10px; border-radius: var(--r-md); }
  @media (max-width: 480px) {
    .billing-fields { grid-template-columns: 1fr 1fr; }
    .billing-fields .field:first-child { grid-column: 1 / -1; }
  }
  @media (max-width: 620px) {
    .weekly-forecast summary { display: grid; grid-template-columns: 1fr auto; gap: 2px; }
    .weekly-forecast summary::after { grid-row: 1; grid-column: 2; }
    .weekly-forecast summary span { grid-column: 1 / -1; }
  }

  /* Row 2: Two-Pane Workspace Grid (Left Member Ledger + Right Telemetry Stack) */
  .workspace-grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1.94fr) minmax(304px, 1fr);
    gap: 10px;
  }
  .panel-card {
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    border-radius: var(--r-lg);
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }
  .panel-head {
    padding: 10px 16px;
    border-bottom: 1px solid var(--hairline-soft);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 10px;
    flex-wrap: wrap;
    flex-shrink: 0;
  }
  .panel-title-wrap {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 2px 8px;
    min-width: 0;
  }
  .panel-h2 {
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1.35;
    color: var(--ink);
    white-space: normal;
  }
  .panel-caption {
    font-size: 11.5px;
    line-height: 1.4;
    color: var(--muted);
    white-space: normal;
  }
  .ribbon-head-note {
    margin-left: auto;
    text-align: right;
    font-size: 11px;
  }
  .ribbon-head-note:empty { display: none; }

  /* Share Ribbon Strip inside Left Card */
  .ribbon-strip {
    padding: 8px 16px 7px;
    background: var(--canvas-soft);
    border-bottom: 1px solid var(--hairline-soft);
    flex-shrink: 0;
  }
  .ribbon-track {
    width: 100%;
    min-height: 6px;
    display: flex;
    align-items: flex-start;
    gap: 2px;
    overflow: visible;
    background: transparent;
  }
  .ribbon-track:empty {
    height: 6px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
  }
  .ribbon-seg-btn {
    min-width: 4px;
    padding: 0;
    border: none;
    background: transparent;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 3px;
    cursor: pointer;
    overflow: visible;
    text-align: right;
  }
  .ribbon-seg-btn:focus-visible {
    outline: none;
  }
  .ribbon-seg-btn:focus-visible .ribbon-label {
    outline: 1.5px solid var(--primary);
    outline-offset: 1px;
  }
  .ribbon-bar {
    display: block;
    width: 100%;
    height: 6px;
    transition: opacity 0.12s ease, transform 0.12s ease;
    transform-origin: center;
  }
  .ribbon-seg-btn:first-child .ribbon-bar { border-radius: var(--r-pill) 0 0 var(--r-pill); }
  .ribbon-seg-btn:last-child .ribbon-bar { border-radius: 0 var(--r-pill) var(--r-pill) 0; }
  .ribbon-seg-btn:only-child .ribbon-bar { border-radius: var(--r-pill); }
  .ribbon-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--body);
    font-size: 11px;
    line-height: 1.3;
    white-space: nowrap;
    transition: color 0.12s ease;
  }
  .ribbon-label strong {
    color: var(--ink);
    font-weight: 500;
  }
  .ribbon-seg-btn:hover .ribbon-bar { opacity: 0.82; transform: scaleY(1.25); }
  .ribbon-seg-btn:hover .ribbon-label { color: var(--ink); }
  .ribbon-seg-btn.is-active .ribbon-bar { transform: scaleY(1.25); }
  .ribbon-seg-btn.is-active .ribbon-label { color: var(--ink); }
  .ribbon-seg-btn.is-active .ribbon-label strong { font-weight: 600; }
  .ribbon-label .dot { transition: transform 0.12s ease; }
  .ribbon-seg-btn:hover .ribbon-label .dot,
  .ribbon-seg-btn.is-active .ribbon-label .dot { transform: scale(1.3); }
  .ribbon-track.is-wrapped .ribbon-label { display: none; }
  .ribbon-track:not(.is-wrapped):not(:empty) + .legend-list {
    display: none;
  }
  .legend-list {
    margin-top: 5px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 3px;
    font-size: 11.5px;
    color: var(--body);
  }
  .legend-list:not(:has(.legend-items)) {
    flex-direction: row;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 10px;
  }
  .legend-caption {
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.3;
  }
  .legend-items {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: nowrap;
  }
  .legend-items.is-aligned {
    position: relative;
    display: block;
  }
  .legend-items.is-aligned .legend-item {
    position: absolute;
    top: 0;
  }
  .legend-items.is-wrapped {
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    border-radius: var(--r-pill);
    border: 1px solid transparent;
    background: transparent;
    color: var(--body);
    font-size: 11.5px;
    line-height: 1.35;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color 0.12s ease, border-color 0.12s ease, color 0.12s ease;
  }
  .legend-item:hover {
    background: var(--hover);
    border-color: var(--hairline);
    color: var(--ink);
  }
  .legend-item.is-active {
    background: var(--surface-card);
    border-color: var(--hairline-strong);
    color: var(--ink);
  }
  .legend-item strong {
    color: var(--ink);
    font-weight: 500;
  }
  .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }

  /* Member Ledger Table */
  .table-wrap {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  table { width: 100%; min-width: 640px; border-collapse: collapse; }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--surface-card);
    text-align: left;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.03em;
    color: var(--muted);
    padding: 9px 10px;
    border-bottom: 1px solid var(--hairline);
    white-space: nowrap;
  }
  th.sortable { cursor: pointer; user-select: none; }
  th.sortable:hover { color: var(--ink); }
  th.sortable.active-sort { color: var(--ink); }
  .sort-ind { display: inline-block; margin-left: 3px; font-size: 10px; color: var(--primary); }
  .sort-ind:empty { display: none; }
  th:first-child, td:first-child { padding-left: 16px; }
  th:last-child, td:last-child { padding-right: 16px; padding-left: 12px; }
  th.r, td.r { text-align: right; }
  th.c, td.c { text-align: center; }
  th.col-cap { width: 196px; }
  th.col-share { width: 112px; white-space: normal; }
  th.col-tok { width: 140px; }
  th.col-model { width: 176px; }
  td {
    padding: 11px 10px;
    border-bottom: 1px solid var(--hairline-soft);
    vertical-align: middle;
  }
  tr.member-row { cursor: pointer; transition: background-color 0.12s ease; }
  tr.member-row:hover td { background: var(--canvas-soft); }
  tr.member-row.is-me td { background: var(--me-bg); }
  tr.member-row.is-me td:first-child { box-shadow: inset 2px 0 0 var(--primary); }
  tr.member-row.is-expanded td {
    background: var(--canvas-soft);
    border-bottom-color: transparent;
  }
  tr.detail-row td {
    background: var(--canvas-soft);
    padding: 2px 14px 10px;
    border-bottom: 1px solid var(--hairline);
  }

  .member-cell { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
  .member-info { min-width: 0; flex: 1; }
  .toggle-tri {
    width: 18px;
    height: 18px;
    margin-top: 2px;
    border-radius: 5px;
    display: inline-grid;
    place-items: center;
    color: var(--muted);
    transition: transform 0.14s ease, background-color 0.12s ease, color 0.12s ease;
    flex-shrink: 0;
  }
  tr.member-row:hover .toggle-tri { background: var(--hover); color: var(--ink); }
  .toggle-tri.open { transform: rotate(90deg); color: var(--ink); }
  .member-name-row { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; row-gap: 3px; }
  .member-name-row .ntag { padding: 1px 6px; font-size: 10.5px; letter-spacing: 0; line-height: 1.45; }
  .member-name { font-weight: 600; font-size: 13.5px; color: var(--ink); margin-right: 1px; }
  .member-sub {
    font-size: 11px;
    color: var(--muted);
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 3px 10px;
    margin-top: 4px;
    line-height: 1.35;
  }
  .member-dev-row {
    font-size: 10.5px;
    color: var(--muted);
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 3px 6px;
    margin-top: 3px;
    line-height: 1.35;
  }
  .member-dev-row .ntag { padding: 0 5px; font-size: 10px; line-height: 1.5; letter-spacing: 0; }
  .dev-tag-chip {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border-radius: var(--r-xs);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    color: var(--ink);
    font-size: 10px;
    font-weight: 600;
    line-height: 1.5;
    white-space: nowrap;
  }
  .dev-cnt-chip {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border-radius: var(--r-xs);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    color: var(--muted);
    font-size: 10px;
    line-height: 1.5;
    white-space: nowrap;
  }
  .dev-cnt-chip.is-multi {
    background: var(--warn-bg);
    border-color: transparent;
    color: var(--warn);
    font-weight: 600;
  }
  .member-dev-plat { color: var(--body); font-weight: 500; white-space: nowrap; }
  .member-dev-net { opacity: 0.9; white-space: nowrap; }
  .member-email-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--body);
    min-width: 0;
    word-break: break-all;
  }
  .acct-check-ico {
    color: var(--good);
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
  }
  .meta-sep { color: var(--muted-soft); user-select: none; }
  .meta-chunk { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
  .nw { white-space: nowrap; }
  .live-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
  .live-dot.on { background: var(--good); }
  .live-dot.idle { background: transparent; border: 1.5px solid var(--muted-soft); box-sizing: border-box; }
  .live-dot.off { background: var(--warn); }

  /* Quota Progress Bar */
  .meter-box { min-width: 172px; }
  .meter-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 2px 6px;
    flex-wrap: wrap;
    font-size: 11.5px;
    margin-bottom: 5px;
  }
  .meter-pct { font-weight: 600; color: var(--ink); }
  .meter-pct.warn { color: var(--warn); }
  .meter-pct.over { color: var(--danger); }
  .meter-cap { color: var(--muted); font-size: 11px; }
  .meter-track {
    width: 100%;
    height: 5px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    overflow: hidden;
  }
  .meter-fill { height: 100%; border-radius: var(--r-pill); transition: width 0.2s ease; }
  .meter-fill.ok { background: var(--good); }
  .meter-fill.warn { background: var(--warn); }
  .meter-fill.over { background: var(--danger); }
  .meter-pool-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
    font-size: 10.5px;
    color: var(--muted);
    margin-bottom: 4px;
    font-family: var(--font-sans);
  }
  .meter-pools {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .meter-pool-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .meter-pool-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    line-height: 1.2;
  }
  .meter-fam {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    line-height: 1;
    font-family: var(--font-sans);
    font-weight: 500;
    color: var(--body);
    white-space: nowrap;
  }
  .meter-val {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: var(--ink);
    white-space: nowrap;
  }
  .meter-val.ok { color: var(--good); }
  .meter-val.warn { color: var(--warn); }
  .meter-val.over { color: var(--danger); }
  .meter-val.zero { color: var(--muted); font-weight: 500; }
  .meter-val-wrap {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    white-space: nowrap;
  }
  .meter-val-tag {
    font-family: var(--font-sans);
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
  }
  .meter-val-tag.warn { color: var(--warn); }
  .meter-val-tag.over { color: var(--danger); }
  .meter-track.is-compact { height: 4px; }

  .spend-cell { font-size: 14px; font-weight: 600; color: var(--ink); white-space: nowrap; }
  .sub-cell { font-size: 11px; line-height: 1.35; color: var(--muted); margin-top: 2px; }
  td.r .sub-cell {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 1px 7px;
  }
  td.c .sub-cell {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 1px 7px;
  }
  .model-cell-main { font-size: 13px; font-weight: 500; line-height: 1.35; color: var(--ink); word-break: break-word; }
`;
