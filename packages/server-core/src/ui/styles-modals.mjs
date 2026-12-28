// Expanded detail pane, telemetry charts, admin/guide modals, animations, and quota gauges styles.

export const STYLES_MODALS = `  /* Expanded Row 3-Col Sub-Pane */
  .detail-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 9px;
    align-items: stretch;
  }
  .detail-col {
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    min-width: 0;
  }
  .detail-col-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 8px;
    flex-wrap: wrap;
    padding-bottom: 5px;
    border-bottom: 1px solid var(--hairline-soft);
  }
  .detail-col h4 {
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1.3;
    color: var(--ink);
    margin: 0;
  }
  .detail-col-meta {
    font-size: 10.5px;
    line-height: 1.3;
    color: var(--muted);
    white-space: normal;
    margin-left: auto;
    text-align: right;
  }
  .detail-win-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .detail-pool-card {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 7px 9px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }
  .detail-pool-card.is-over {
    border-color: color-mix(in srgb, var(--danger) 28%, var(--hairline-soft));
  }
  .detail-pool-card.is-warn {
    border-color: color-mix(in srgb, var(--warn) 30%, var(--hairline-soft));
  }
  .detail-pool-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 8px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .detail-pool-title-grp {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .detail-pool-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--ink);
    line-height: 1.3;
  }
  .detail-pool-title-grp .ntag {
    padding: 0 5px;
    font-size: 9.5px;
    line-height: 1.5;
  }
  .detail-pool-val {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    font-size: 11px;
    line-height: 1.25;
    margin-left: auto;
    white-space: nowrap;
  }
  .detail-pool-est {
    font-size: 9.5px;
    color: var(--muted);
    font-weight: 400;
  }
  .detail-pool-cap {
    font-size: 10.5px;
    color: var(--muted);
  }
  .detail-pool-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 3px 8px;
    flex-wrap: wrap;
    font-size: 10px;
    line-height: 1.3;
    color: var(--muted);
  }
  .detail-pool-meta-left {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .detail-prov-tag {
    display: inline-flex;
    align-items: center;
    padding: 0 5px;
    border-radius: var(--r-xs);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-size: 9.5px;
    line-height: 1.45;
    color: var(--muted);
    white-space: nowrap;
  }
  .detail-pool-reset {
    margin-left: auto;
    color: var(--muted);
    white-space: nowrap;
  }
  .detail-hist-box {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 7px 9px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .detail-hist-head {
    font-size: 10px;
    font-weight: 600;
    color: var(--muted);
    line-height: 1.2;
  }
  .detail-hist-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .detail-hist-lbl {
    color: var(--body);
    font-weight: 500;
  }
  .detail-win-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 2px 8px;
    flex-wrap: wrap;
    font-size: 10.5px;
    line-height: 1.3;
    margin-bottom: 1px;
  }
  .detail-win-head > span:last-child {
    margin-left: auto;
    text-align: right;
  }
  .detail-win-sub {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px 8px;
    flex-wrap: wrap;
    font-size: 10px;
    line-height: 1.25;
    color: var(--muted);
    margin-bottom: 2px;
  }
  .detail-kv-grid {
    margin-top: auto;
    padding-top: 6px;
    border-top: 1px solid var(--hairline-soft);
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 4px;
  }
  .detail-kv-tile {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 4px 7px;
    min-width: 0;
  }
  .detail-kv-lbl {
    font-size: 9.5px;
    color: var(--muted);
    line-height: 1.2;
    margin-bottom: 1px;
  }
  .detail-kv-val {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0 4px;
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1.3;
    color: var(--ink);
    word-break: break-word;
  }
  .detail-kv-val span {
    color: var(--muted);
    font-weight: 400;
  }
  .d7-summary {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 4px;
  }
  .d7-stat {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 4px 6px;
    min-width: 0;
  }
  .d7-stat-lbl {
    font-size: 9.5px;
    color: var(--muted);
    line-height: 1.2;
    margin-bottom: 1px;
  }
  .d7-stat-val {
    font-size: 11px;
    font-weight: 600;
    color: var(--ink);
    line-height: 1.2;
    white-space: nowrap;
  }
  .d7-stat-sub {
    font-size: 9px;
    color: var(--muted);
    line-height: 1.2;
    margin-top: 1px;
    white-space: nowrap;
  }
  .d7-chart {
    flex: 1;
    min-height: 82px;
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    padding: 0;
    user-select: none;
  }
  .d7-plot {
    position: relative;
    flex: 1;
    min-height: 58px;
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 4px;
    align-items: end;
    padding: 15px 2px 0;
  }
  .d7-avg-layer {
    position: absolute;
    left: 0;
    right: 0;
    top: 15px;
    bottom: 0;
    pointer-events: none;
  }
  .d7-avg-line {
    position: absolute;
    left: 0;
    right: 0;
    z-index: 1;
    border-top: 1px dashed var(--hairline-strong);
  }
  .d7-avg-lbl {
    position: absolute;
    right: 0;
    z-index: 3;
    font-size: 9px;
    line-height: 1.25;
    color: var(--muted);
    background: var(--surface-card);
    border: 1px solid var(--hairline-soft);
    padding: 0 4px;
    border-radius: 3px;
  }
  .mini-col {
    position: relative;
    z-index: 2;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    cursor: pointer;
    padding: 0 2px;
    border-radius: var(--r-xs);
    outline: none;
  }
  .mini-col.is-cycle-start::before {
    content: "";
    position: absolute;
    left: -2px;
    top: -12px;
    bottom: 0;
    border-left: 1px dashed var(--hairline-strong);
    pointer-events: none;
  }
  .mini-bar {
    position: relative;
    width: 100%;
    max-width: 24px;
    min-height: 3px;
    border-radius: 4px 4px 1px 1px;
    transition: opacity 0.12s ease, transform 0.12s ease, box-shadow 0.12s ease;
  }
  .mini-val {
    position: absolute;
    bottom: calc(100% + 3px);
    left: 50%;
    transform: translateX(-50%);
    font-size: 9.5px;
    line-height: 1;
    color: var(--muted);
    white-space: nowrap;
    pointer-events: none;
    transition: color 0.12s ease;
  }
  .d7-chart.is-hovering .mini-col:not(.is-active) .mini-bar { opacity: 0.55; }
  .mini-col.is-active .mini-bar,
  .mini-col:hover .mini-bar {
    opacity: 1;
    box-shadow: 0 0 0 1.5px var(--surface-card), 0 0 0 2.5px var(--primary-soft);
  }
  .mini-col.is-active .mini-val,
  .mini-col:hover .mini-val {
    color: var(--ink);
    font-weight: 600;
  }
  .d7-axis {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 4px;
    padding: 3px 2px 0;
    border-top: 1px solid var(--hairline-soft);
  }
  .d7-day {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    cursor: pointer;
    min-width: 0;
  }
  .mini-lbl {
    font-size: 10px;
    color: var(--muted);
    line-height: 1.1;
    transition: color 0.12s ease;
  }
  .d7-day.is-today .mini-lbl,
  .d7-day.is-active .mini-lbl {
    color: var(--ink);
    font-weight: 600;
  }
  .d7-day-tag {
    font-size: 8.5px;
    line-height: 1.15;
    padding: 0 3px;
    border-radius: 3px;
    color: var(--muted);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    white-space: nowrap;
  }
  .d7-day-tag.is-today {
    color: var(--primary);
    background: var(--primary-soft);
    border-color: transparent;
    font-weight: 600;
  }
  .d7-readout {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 8px;
    flex-wrap: wrap;
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 4px 8px;
    font-size: 10px;
    line-height: 1.3;
    color: var(--body);
  }
  .d7-readout-left {
    display: flex;
    align-items: center;
    gap: 5px;
    color: var(--ink);
    font-weight: 600;
    white-space: nowrap;
  }
  .d7-readout-badge {
    font-size: 9.5px;
    font-weight: 500;
    padding: 0 4px;
    border-radius: 3px;
    background: var(--primary-soft);
    color: var(--primary);
  }
  .d7-readout-badge.is-cycle {
    background: var(--surface-strong);
    color: var(--body);
  }
  .d7-readout-right {
    color: var(--muted);
    margin-left: auto;
    text-align: right;
  }
  .detail-dev-dock {
    margin-top: auto;
    padding-top: 7px;
    border-top: 1px solid var(--hairline-soft);
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .dev-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .dev-item {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 5px 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .dev-sync-line {
    font-size: 9.5px;
    line-height: 1.25;
    color: var(--muted);
  }
  .ver-rec-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ver-rec-card {
    border-radius: var(--r-sm);
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    border: 1px solid var(--hairline);
    background: var(--canvas-soft);
  }
  .ver-rec-card.is-update {
    background: var(--warn-bg);
    border-color: color-mix(in srgb, var(--warn) 30%, var(--hairline));
  }
  .ver-rec-card.is-blocked {
    background: var(--danger-bg);
    border-color: color-mix(in srgb, var(--danger) 28%, var(--hairline));
  }
  .ver-rec-card.is-recovered {
    background: var(--good-bg);
    border-color: color-mix(in srgb, var(--good) 28%, var(--hairline));
  }
  .ver-rec-head {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .ver-rec-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.25;
    color: var(--ink);
  }
  .ver-rec-card.is-update .ver-rec-badge { color: var(--warn); }
  .ver-rec-card.is-blocked .ver-rec-badge { color: var(--danger); }
  .ver-rec-card.is-recovered .ver-rec-badge { color: var(--good); }
  .ver-rec-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: currentColor;
  }
  .ver-rec-dev {
    font-size: 11px;
    font-weight: 600;
    color: var(--ink);
    padding: 1px 5px;
    border-radius: var(--r-xs);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    line-height: 1.3;
  }
  .ver-rec-time {
    font-size: 10px;
    color: var(--muted);
    margin-left: auto;
    white-space: nowrap;
  }
  .ver-rec-ver-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    font-size: 10.5px;
    line-height: 1.3;
  }
  .ver-rec-chip {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: var(--r-xs);
    border: 1px solid var(--hairline);
    background: var(--surface-card);
    color: var(--body);
  }
  .ver-rec-chip.is-min {
    color: var(--ink);
    font-weight: 600;
  }
  .ver-rec-arrow {
    color: var(--muted);
    font-size: 10.5px;
  }
  .ver-rec-sub {
    font-size: 10px;
    color: var(--muted);
    line-height: 1.3;
  }
  .ver-rec-warn-note {
    font-size: 11px;
    color: var(--body);
    line-height: 1.4;
  }
  .ver-rec-foot {
    padding-top: 6px;
    border-top: 1px dashed color-mix(in srgb, var(--warn) 26%, var(--hairline));
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .ver-rec-card.is-blocked .ver-rec-foot {
    border-top-color: color-mix(in srgb, var(--danger) 24%, var(--hairline));
  }
  .ver-rec-cmd-line {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--body);
  }
  .ver-rec-cmd-lbl {
    color: var(--muted);
    white-space: nowrap;
  }
  .ver-rec-code {
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: var(--r-xs);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    color: var(--ink);
  }
  .ver-rec-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .ver-rec-actions .btn {
    width: 100%;
    height: 26px;
    padding: 0 7px;
    font-size: 11px;
    background: var(--surface-card);
    border-color: var(--hairline-strong);
    justify-content: center;
    gap: 4px;
    white-space: nowrap;
  }
  .ver-rec-actions .btn:hover {
    border-color: var(--muted);
    color: var(--ink);
  }
  .ver-rec-details {
    margin-top: 8px;
    border: 1px solid var(--hairline);
    border-radius: var(--r-sm);
    background: var(--surface-card);
    overflow: hidden;
  }
  .ver-rec-details.is-update {
    border-color: color-mix(in srgb, var(--warn) 32%, var(--hairline));
  }
  .ver-rec-details.is-blocked {
    border-color: color-mix(in srgb, var(--danger) 30%, var(--hairline));
  }
  .ver-rec-details.is-recovered {
    border-color: color-mix(in srgb, var(--good) 28%, var(--hairline));
  }
  .ver-rec-summary {
    padding: 6px 9px;
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    user-select: none;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--ink);
  }
  .ver-rec-summary::-webkit-details-marker { display: none; }
  .ver-rec-summary::after {
    content: "";
    width: 5.5px;
    height: 5.5px;
    flex-shrink: 0;
    border-right: 1.5px solid var(--muted);
    border-bottom: 1.5px solid var(--muted);
    transform: rotate(45deg);
    margin-top: -2px;
    transition: transform 0.15s ease;
  }
  .ver-rec-details[open] > .ver-rec-summary::after {
    transform: rotate(-135deg);
    margin-top: 2px;
  }
  .ver-rec-summary-left {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .ver-rec-details.is-update .ver-rec-summary-left { color: var(--warn); }
  .ver-rec-details.is-blocked .ver-rec-summary-left { color: var(--danger); }
  .ver-rec-details.is-recovered .ver-rec-summary-left { color: var(--good); }
  .ver-rec-details .ver-rec-list {
    padding: 0 8px 8px;
  }
  .dev-top, .dev-bot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px 8px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .dev-id-grp {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--body);
  }
  .dev-id-tag { font-weight: 600; color: var(--ink); }
  .dev-id-grp .ntag { padding: 0 5px; font-size: 10px; line-height: 1.5; }
  .dev-time { font-size: 10px; color: var(--muted); white-space: nowrap; flex-shrink: 0; margin-left: auto; }
  .dev-net {
    font-size: 10.5px;
    line-height: 1.35;
    color: var(--muted);
    min-width: 0;
    white-space: normal;
    word-break: break-word;
  }
  .dev-usage {
    font-size: 10.5px;
    color: var(--body);
    font-weight: 500;
    white-space: nowrap;
    flex-shrink: 0;
    margin-left: auto;
  }
  .detail-model-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-sm);
    padding: 7px 9px;
  }
  .detail-empty-slot {
    padding: 8px 10px;
    border-radius: var(--r-sm);
    background: var(--canvas-soft);
    border: 1px dashed var(--hairline);
    font-size: 10.5px;
    line-height: 1.35;
    color: var(--muted);
    text-align: center;
  }
  .detail-model-item {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .detail-model-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
    font-size: 11px;
    line-height: 1.3;
  }
  .detail-model-track {
    width: 100%;
    height: 4px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    overflow: hidden;
  }
  .detail-model-fill {
    height: 100%;
    border-radius: var(--r-pill);
  }
  .detail-audit-box {
    padding: 8px 10px;
    border-radius: var(--r-sm);
    background: var(--danger-bg);
    border: 1px solid color-mix(in srgb, var(--danger) 28%, var(--hairline));
  }
  .detail-audit-box.is-warn {
    background: var(--warn-bg);
    border-color: color-mix(in srgb, var(--warn) 32%, var(--hairline));
  }
  .detail-audit-box.is-info {
    background: var(--canvas-soft);
    border-color: var(--hairline);
  }
  .detail-audit-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px 6px;
    flex-wrap: wrap;
    font-size: 11px;
    font-weight: 600;
    color: var(--danger);
  }
  .detail-audit-box.is-warn .detail-audit-head {
    color: var(--warn);
  }
  .detail-audit-box.is-info .detail-audit-head {
    color: var(--body);
  }
  .detail-audit-head span:first-child {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .detail-audit-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    flex-shrink: 0;
  }
  .detail-audit-time {
    font-size: 10.5px;
    font-weight: 400;
    color: var(--muted);
    flex-shrink: 0;
  }
  .detail-audit-dismiss {
    border: 1px solid var(--hairline);
    background: var(--surface-card);
    color: var(--muted);
    border-radius: var(--r-xs);
    padding: 0 6px;
    font-size: 10px;
    line-height: 1.55;
    cursor: pointer;
    transition: color .12s ease, border-color .12s ease;
  }
  .detail-audit-dismiss:hover {
    color: var(--ink);
    border-color: var(--hairline-strong);
  }
  .detail-audit-body {
    margin-top: 4px;
    font-size: 11px;
    line-height: 1.5;
    color: var(--ink);
    word-break: break-word;
  }
  .detail-audit-explain {
    margin-top: 5px;
    padding-top: 5px;
    border-top: 1px dashed color-mix(in srgb, var(--danger) 22%, var(--hairline));
    font-size: 10.5px;
    line-height: 1.5;
    color: var(--body);
    word-break: break-word;
  }
  .detail-audit-box.is-warn .detail-audit-explain {
    border-top-color: color-mix(in srgb, var(--warn) 26%, var(--hairline));
  }
  .detail-audit-box.is-info .detail-audit-explain {
    border-top-color: var(--hairline);
  }
  .detail-foot-meta {
    padding-top: 5px;
    border-top: 1px solid var(--hairline-soft);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 2px 8px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--muted);
  }

  /* Empty Onboarding Pane inside Left Card */
  .empty-pane {
    margin: 16px;
    padding: 20px 22px;
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
  }
  .empty-pane h3 {
    font-size: 15px;
    font-weight: 500;
    color: var(--ink);
    margin-bottom: 8px;
  }
  .empty-steps {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12.5px;
    color: var(--body);
    margin-bottom: 14px;
  }
  .empty-code {
    margin-bottom: 14px;
    padding: 9px 12px;
    border-radius: var(--r-md);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-size: 12px;
    line-height: 1.5;
    color: var(--ink);
    white-space: pre-wrap;
    word-break: break-all;
  }

  /* Right Column: KPI Pair + Compact Activity Chart + Model Mix */
  .telemetry-col {
    display: grid;
    grid-template-rows: auto auto minmax(0, 1fr);
    gap: 10px;
    min-height: 0;
  }
  .telemetry-kpi-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    min-width: 0;
  }
  .panel-body {
    flex: 1;
    min-height: 0;
    padding: 12px 16px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    overflow: auto;
  }
  .svg-wrap { position: relative; width: 100%; flex: 1; display: flex; align-items: center; justify-content: center; min-height: 92px; }
  .svg-chart { width: 100%; height: auto; max-height: 122px; aspect-ratio: 560 / 150; display: block; overflow: visible; }
  .h-bar-rect { transition: fill-opacity 0.12s ease; }
  .h-bar-g:hover .h-bar-rect { fill-opacity: 1; }
  .chart-tip {
    position: absolute;
    top: 0;
    right: 0;
    max-width: 100%;
    font-size: 11px;
    line-height: 1.35;
    text-align: right;
    color: var(--ink);
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    padding: 2px 8px;
    border-radius: var(--r-xs);
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.1s ease;
    z-index: 3;
  }
  .chart-tip.show { opacity: 1; }

  .model-list { display: flex; flex-direction: column; gap: 9px; width: 100%; }
  .model-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    line-height: 1.35;
    margin-bottom: 3px;
  }
  .model-name {
    display: inline-flex;
    align-items: flex-start;
    gap: 6px;
    font-weight: 500;
    line-height: 1.35;
    color: var(--ink);
    min-width: 0;
    flex: 1;
  }
  .model-name .dot {
    margin-top: 4.5px;
    flex-shrink: 0;
  }
  .model-name-text {
    min-width: 0;
    flex: 1;
    word-break: break-word;
  }
  .model-name-text .ntag {
    vertical-align: 1px;
  }
  .tok-strip {
    margin-top: 10px;
    padding-top: 9px;
    border-top: 1px solid var(--hairline-soft);
    width: 100%;
    flex-shrink: 0;
  }
  .tok-strip-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    margin-bottom: 5px;
  }
  .tok-bar {
    height: 5px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    display: flex;
    overflow: hidden;
    gap: 1.5px;
  }
  .tok-bar > span { height: 100%; min-width: 2px; }
  .tok-legend {
    margin-top: 5px;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--muted);
  }

  /* Compact 1-Line Console Footer */
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px 12px;
    flex-wrap: wrap;
    font-size: 11px;
    line-height: 1.4;
    color: var(--muted);
    flex-shrink: 0;
    padding: 0 60px 0 2px;
  }
  .foot > span:last-child {
    white-space: nowrap;
    margin-left: auto;
  }
  .foot-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .foot-link {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--muted);
    text-decoration: none;
    transition: color 0.14s ease;
  }
  .foot-link:hover {
    color: var(--ink);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  /* Cursor Settings-Style 2-Pane Modal & Guide Modal */
  .overlay {
    position: fixed;
    inset: 0;
    background: rgba(20, 20, 19, 0.42);
    backdrop-filter: blur(2px);
    -webkit-backdrop-filter: blur(2px);
    display: none;
    justify-content: center;
    align-items: center;
    padding: 20px;
    overscroll-behavior: contain;
    z-index: 50;
  }
  .overlay.open { display: flex; }
  #upgradeOverlay { z-index: 60; }
  html.modal-open,
  body.modal-open {
    overflow: hidden !important;
    overscroll-behavior: none;
  }

  .settings-modal {
    width: min(900px, 95vw);
    height: min(710px, 92vh);
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    border-radius: var(--r-lg);
    display: flex;
    overflow: hidden;
  }
  .settings-modal.is-locked {
    width: min(460px, 94vw);
    height: auto;
    max-height: 90vh;
    max-height: 90dvh;
  }
  .settings-modal.is-locked .settings-sidebar {
    display: none;
  }
  .settings-modal.is-locked #adminAuthBox {
    padding: 24px 26px 26px;
  }
  .settings-modal.is-locked .admin-auth-card {
    margin: 0;
    max-width: none;
  }
  .settings-modal.is-locked .admin-loading-box {
    min-height: 176px;
  }
  .admin-auth-card {
    max-width: 400px;
    margin: 48px auto;
  }
  .settings-sidebar {
    width: 210px;
    background: var(--canvas);
    border-right: 1px solid var(--hairline);
    padding: 16px 12px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .sidebar-head {
    padding: 2px 8px 12px;
    border-bottom: 1px solid var(--hairline);
    margin-bottom: 10px;
  }
  .sidebar-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .sidebar-sub {
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
  }
  .sidebar-nav {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .sidebar-nav button {
    width: 100%;
    text-align: left;
    padding: 7px 10px;
    border-radius: var(--r-md);
    border: 1px solid transparent;
    background: transparent;
    color: var(--body);
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .sidebar-nav button:hover { color: var(--ink); background: var(--hover); }
  .sidebar-nav button.active {
    background: var(--surface-card);
    border-color: var(--hairline);
    color: var(--ink);
  }
  .sidebar-foot {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 10px;
    border-top: 1px solid var(--hairline-soft);
  }
  .sidebar-lock-btn {
    width: 100%;
    color: var(--body);
    background: var(--surface-card);
  }
  .sidebar-lock-btn:hover {
    color: var(--ink);
  }
  .settings-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--surface-card);
  }
  .settings-topbar {
    height: 46px;
    padding: 0 20px;
    border-bottom: 1px solid var(--hairline);
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .settings-pane-title { font-size: 14px; font-weight: 600; color: var(--ink); }
  .settings-body {
    flex: 1;
    min-height: 0;
    padding: 18px 22px 28px;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    touch-action: pan-y;
    scrollbar-gutter: stable;
  }
  .tab-pane { display: none; }
  .tab-pane.active {
    display: block;
    animation: agf-pane-in 0.17s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .modal-card {
    width: min(560px, 100%);
    max-height: 86vh;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    touch-action: pan-y;
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    border-radius: var(--r-lg);
    padding: 20px 22px;
  }
  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 14px;
  }
  .modal-head h2 { font-size: 15px; font-weight: 600; }

  .sec-h { font-size: 13px; font-weight: 600; color: var(--ink); margin: 14px 0 8px; }
  .sec-h:first-child { margin-top: 0; }
  .field { margin-bottom: 8px; min-width: 0; }
  .field label { display: block; font-size: 12px; line-height: 1.4; color: var(--body); margin-bottom: 4px; font-weight: 500; }
  .field input, .field select {
    width: 100%;
    height: 34px;
    padding: 0 11px;
    border-radius: var(--r-md);
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
    font-size: 13px;
  }
  .field input:focus, .field select:focus {
    border-color: var(--primary);
    outline: none;
  }
  .row-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; align-items: start; }
  .row-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; align-items: start; }
  .color-row {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 10px;
    border-radius: var(--r-md);
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
  }
  .color-dots { display: flex; align-items: center; gap: 6px; }
  .color-dot {
    width: 15px;
    height: 15px;
    border-radius: 50%;
    border: 1px solid rgba(38, 37, 30, 0.16);
    cursor: pointer;
    padding: 0;
  }
  .color-dot.active { box-shadow: 0 0 0 2px var(--surface-card), 0 0 0 3.5px var(--ink); }
  .color-sep { width: 1px; height: 14px; background: var(--hairline-strong); flex-shrink: 0; }
  .color-custom {
    position: relative;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    overflow: hidden;
    border: 1px solid var(--hairline-strong);
    flex-shrink: 0;
  }
  .color-custom input[type="color"] {
    position: absolute;
    inset: -6px;
    width: 28px;
    height: 28px;
    padding: 0;
    border: none;
    background: transparent;
    cursor: pointer;
  }
  .invite-box {
    margin-top: 12px;
    padding: 12px 14px;
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-strong);
    word-break: break-all;
    font-size: 12px;
  }
  .member-admin-card {
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    padding: 9px 12px;
    margin-bottom: 7px;
  }
  .member-admin-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    flex-wrap: wrap;
  }
  .member-admin-info {
    min-width: 0;
    flex: 1 1 240px;
  }
  .member-admin-name-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    row-gap: 3px;
  }
  .member-admin-meta {
    font-size: 11px;
    line-height: 1.4;
    color: var(--muted);
    margin-top: 3px;
    word-break: break-word;
  }
  .member-admin-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    flex-shrink: 0;
    margin-left: auto;
  }
  .member-edit-form {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--hairline);
    display: none;
  }
  .member-edit-form.open { display: block; }
  .manual-lock-fields[hidden] { display: none; }
  .manual-scope-note {
    margin: 5px 0 9px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--body);
    overflow-wrap: anywhere;
  }
  .quota-budget-box {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    padding: 9px 11px;
    margin-bottom: 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .quota-budget-box.is-over {
    border-color: color-mix(in srgb, var(--danger) 42%, var(--hairline));
    background: color-mix(in srgb, var(--danger-bg) 45%, var(--canvas-soft));
  }
  .quota-budget-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px 10px;
    flex-wrap: wrap;
    font-size: 11.5px;
    line-height: 1.35;
  }
  .quota-budget-title {
    font-weight: 600;
    color: var(--ink);
  }
  .quota-budget-stat {
    font-size: 11px;
    color: var(--body);
  }
  .quota-budget-stat.is-full { color: var(--good); font-weight: 600; }
  .quota-budget-stat.is-over { color: var(--danger); font-weight: 600; }
  .quota-budget-track {
    height: 6px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    overflow: hidden;
    display: flex;
    gap: 1px;
  }
  .quota-budget-seg {
    height: 100%;
    transition: width .16s ease;
    min-width: 2px;
  }
  .quota-budget-legend {
    display: flex;
    align-items: center;
    gap: 4px 10px;
    flex-wrap: wrap;
    font-size: 10.5px;
    color: var(--muted);
  }
  .quota-budget-item {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }
  .quota-field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 4px;
  }
  .quota-field-head label {
    margin-bottom: 0;
  }
  .quota-fill-btn {
    border: 1px solid var(--hairline);
    background: var(--canvas-soft);
    color: var(--body);
    border-radius: var(--r-sm);
    padding: 1px 6px;
    font-size: 10.5px;
    line-height: 1.45;
    cursor: pointer;
    flex-shrink: 0;
    transition: background .12s ease, border-color .12s ease, color .12s ease;
  }
  .quota-fill-btn:hover {
    border-color: var(--primary);
    color: var(--primary);
    background: var(--surface-card);
  }
  .quota-live-hint {
    margin-top: 4px;
    font-size: 10.5px;
    line-height: 1.4;
    color: var(--muted);
    word-break: break-word;
  }
  .quota-live-hint.is-full { color: var(--good); }
  .quota-live-hint.is-warn { color: var(--warn); }
  .quota-live-hint.is-over { color: var(--danger); font-weight: 500; }
  .field input.is-invalid {
    border-color: var(--danger);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--danger) 18%, transparent);
  }
  .quota-budget-head-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-left: auto;
    flex-wrap: wrap;
  }
  .quota-budget-box.is-batch {
    padding: 12px 14px;
    border-radius: var(--r-lg);
    gap: 10px;
  }
  .quota-budget-title-wrap {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .quota-batch-sub {
    font-size: 11px;
    font-weight: 400;
    color: var(--muted);
  }
  .quota-budget-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: var(--r-pill);
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1.45;
    background: var(--surface-strong);
    color: var(--body);
  }
  .quota-budget-pill.is-full {
    background: var(--good-bg);
    color: var(--good);
    font-weight: 600;
  }
  .quota-budget-pill.is-over {
    background: var(--danger-bg);
    color: var(--danger);
    font-weight: 600;
  }
  .quota-batch-panel {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .quota-bar-wrap {
    position: relative;
    padding: 6px 0 4px;
    user-select: none;
    -webkit-user-select: none;
  }
  .quota-budget-track.is-interactive {
    height: 10px;
    gap: 0;
    background: var(--surface-strong);
    box-shadow: inset 0 1px 2px rgba(0, 0, 0, .07);
  }
  .quota-budget-track.is-interactive .quota-budget-seg {
    min-width: 0;
    background-image: linear-gradient(180deg, rgba(255, 255, 255, .18) 0%, rgba(0, 0, 0, .04) 100%);
    box-shadow: inset -1.5px 0 0 var(--surface-card);
  }
  .quota-budget-track.is-interactive .quota-budget-seg.is-last-seg {
    box-shadow: none;
  }
  .quota-bar-wrap.is-dragging .quota-budget-seg,
  .quota-bar-wrap.is-dragging .quota-bar-handle {
    transition: none;
  }
  .quota-bar-handles {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .quota-bar-handle {
    position: absolute;
    top: calc(50% + 1px);
    left: clamp(5px, var(--h-pct, 0%), calc(100% - 5px));
    width: 18px;
    height: 24px;
    transform: translate(-50%, -50%);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: ew-resize;
    pointer-events: auto;
    touch-action: none;
    z-index: 2;
    transition: left .14s ease;
    background: transparent;
    border: none;
    padding: 0;
  }
  .quota-bar-handle:hover,
  .quota-bar-handle.is-active {
    z-index: 4;
  }
  .quota-bar-handle-grip {
    width: 8px;
    height: 18px;
    border-radius: 4px;
    background: var(--surface-card);
    border: 1px solid color-mix(in srgb, var(--ink) 20%, var(--hairline));
    box-shadow: 0 1px 2px rgba(0, 0, 0, .14), 0 2px 5px rgba(0, 0, 0, .08);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: border-color .12s ease, transform .12s ease, box-shadow .12s ease;
  }
  .quota-bar-handle-grip::after {
    content: '';
    width: 1.5px;
    height: 7px;
    border-radius: 1px;
    background: var(--muted-soft);
    transition: background .12s ease;
  }
  .quota-bar-handle:hover .quota-bar-handle-grip,
  .quota-bar-handle:focus-visible .quota-bar-handle-grip,
  .quota-bar-handle.is-active .quota-bar-handle-grip {
    border-color: var(--primary);
    transform: scale(1.08);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--primary) 16%, transparent), 0 1px 4px rgba(0, 0, 0, .2);
  }
  .quota-bar-handle:hover .quota-bar-handle-grip::after,
  .quota-bar-handle:focus-visible .quota-bar-handle-grip::after,
  .quota-bar-handle.is-active .quota-bar-handle-grip::after {
    background: var(--primary);
  }
  .quota-bar-handle:focus-visible {
    outline: none;
  }
  .quota-bar-tip {
    position: absolute;
    bottom: calc(100% + 4px);
    left: 50%;
    transform: translate(-50%, 2px);
    padding: 2px 7px;
    border-radius: var(--r-xs);
    background: var(--ink);
    color: var(--surface-card);
    font-size: 10px;
    font-weight: 500;
    line-height: 1.45;
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    box-shadow: 0 2px 8px rgba(0, 0, 0, .18);
    transition: opacity .12s ease, transform .12s ease;
  }
  .quota-bar-handle:hover .quota-bar-tip,
  .quota-bar-handle:focus-visible .quota-bar-tip,
  .quota-bar-handle.is-active .quota-bar-tip {
    opacity: 1;
    transform: translate(-50%, 0);
  }
  .quota-batch-grid {
    display: flex;
    flex-direction: column;
    border-radius: var(--r-md);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    overflow: hidden;
  }
  .quota-batch-row {
    display: grid;
    grid-template-columns: minmax(144px, 196px) minmax(0, 1fr) auto;
    align-items: center;
    gap: 10px;
    padding: 9px 12px;
    min-width: 0;
    transition: background .12s ease;
  }
  .quota-batch-row + .quota-batch-row {
    border-top: 1px solid var(--hairline-soft);
  }
  .quota-batch-row:hover,
  .quota-batch-row:focus-within {
    background: var(--hover);
  }
  .quota-batch-name {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    font-size: 12px;
    font-weight: 500;
    color: var(--ink);
    min-width: 0;
  }
  .quota-batch-name-top {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    min-width: 0;
  }
  .quota-batch-name-top .dot {
    flex-shrink: 0;
  }
  .quota-batch-mname {
    word-break: break-word;
    min-width: 0;
  }
  .quota-batch-name-sub {
    padding-left: 13px;
    display: flex;
    align-items: center;
    max-width: 100%;
  }
  .quota-scope-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: var(--r-sm);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
  }
  .quota-scope-tab {
    border: none;
    background: transparent;
    color: var(--muted);
    font-size: 11px;
    font-weight: 500;
    padding: 2px 7px;
    border-radius: calc(var(--r-sm) - 2px);
    cursor: pointer;
    line-height: 1.4;
    transition: background .12s ease, color .12s ease;
  }
  .quota-scope-tab:hover { color: var(--ink); }
  .quota-scope-tab.is-active {
    background: var(--surface-card);
    color: var(--ink);
    box-shadow: 0 1px 2px rgba(0,0,0,.06);
  }
  .quota-batch-override-tag {
    font-size: 10px;
    font-weight: 500;
    color: var(--muted);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-pill);
    padding: 0 5px;
    line-height: 1.5;
    white-space: nowrap;
  }
  .quota-batch-hist-tag {
    font-size: 10px;
    font-weight: 500;
    color: var(--body);
    background: color-mix(in srgb, var(--primary) 8%, var(--canvas-soft));
    border: 1px solid color-mix(in srgb, var(--primary) 22%, var(--hairline));
    border-radius: var(--r-pill);
    padding: 0 5px;
    line-height: 1.5;
    white-space: nowrap;
  }
  .quota-batch-clear-chk {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--body);
    cursor: pointer;
    user-select: none;
    margin-left: auto;
    white-space: nowrap;
  }
  .quota-batch-clear-chk input { margin: 0; cursor: pointer; }
  .quota-batch-inp-wrap {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 24px;
    padding: 0 7px 0 4px;
    border-radius: var(--r-sm);
    border: 1px solid var(--hairline);
    background: var(--canvas-soft);
    flex-shrink: 0;
    transition: border-color .14s ease, box-shadow .14s ease, background .14s ease;
  }
  .quota-batch-inp-wrap:focus-within {
    border-color: var(--primary);
    background: var(--surface-card);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary) 14%, transparent);
  }
  .quota-batch-inp-wrap.is-invalid {
    border-color: var(--danger);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--danger) 14%, transparent);
  }
  .quota-batch-inp-wrap input {
    width: 40px;
    padding: 0 2px;
    font-size: 11.5px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    text-align: right;
    border: none;
    background: transparent;
    color: var(--ink);
    outline: none;
    box-shadow: none;
    -moz-appearance: textfield;
  }
  .quota-batch-inp-wrap input::-webkit-outer-spin-button,
  .quota-batch-inp-wrap input::-webkit-inner-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
  .quota-batch-unit {
    font-size: 10.5px;
    color: var(--muted);
    user-select: none;
  }
  .quota-batch-range {
    -webkit-appearance: none;
    appearance: none;
    width: 100%;
    height: 4px;
    border-radius: var(--r-pill);
    background: linear-gradient(
      to right,
      var(--q-color, var(--primary)) 0%,
      var(--q-color, var(--primary)) var(--q-pct, 0%),
      var(--surface-strong) var(--q-pct, 0%),
      var(--surface-strong) 100%
    );
    outline: none;
    cursor: pointer;
    margin: 2px 0;
    padding: 0;
    border: none;
  }
  .quota-batch-range::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    background: var(--surface-card);
    border: 2px solid var(--q-color, var(--primary));
    box-shadow: 0 1px 3px rgba(0, 0, 0, .2);
    cursor: grab;
    transition: transform .12s ease, box-shadow .12s ease;
  }
  .quota-batch-range::-webkit-slider-thumb:hover {
    transform: scale(1.12);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--q-color, var(--primary)) 20%, transparent), 0 1px 3px rgba(0, 0, 0, .2);
  }
  .quota-batch-range:active::-webkit-slider-thumb {
    cursor: grabbing;
    transform: scale(1.14);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--q-color, var(--primary)) 22%, transparent), 0 1px 4px rgba(0, 0, 0, .22);
  }
  .quota-batch-range::-moz-range-thumb {
    width: 13px;
    height: 13px;
    border-radius: 50%;
    background: var(--surface-card);
    border: 2px solid var(--q-color, var(--primary));
    box-shadow: 0 1px 3px rgba(0, 0, 0, .2);
    cursor: grab;
  }
  .quota-batch-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding-top: 2px;
  }
  .quota-batch-actions-left,
  .quota-batch-actions-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .quota-equal-btn,
  .quota-history-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .quota-hist-tabs {
    height: 28px;
    box-sizing: border-box;
    padding: 2px;
  }
  .quota-hist-tabs .quota-scope-tab {
    height: 100%;
    display: inline-flex;
    align-items: center;
    padding: 0 8px;
    font-size: 11px;
  }
  .quota-batch-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px 12px;
    flex-wrap: wrap;
    padding-top: 2px;
  }
  .quota-batch-notice {
    font-size: 11px;
    line-height: 1.45;
    color: var(--muted);
  }
  .wk-snap-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    flex-wrap: wrap;
    margin-bottom: 8px;
  }
  .wk-snap-top-left {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .wk-snap-top-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .mo-weight-bar {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 7px;
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    padding: 9px 12px;
    margin-bottom: 12px;
  }
  .mo-toolbar-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 7px 10px;
    flex-wrap: wrap;
  }
  .mo-toolbar-row.is-sub {
    padding-top: 7px;
    border-top: 1px solid var(--hairline-soft);
  }
  .mo-weight-left,
  .mo-billing-day {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
  }
  .mo-weight-lbl {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--ink);
    white-space: nowrap;
  }
  .mo-custom-k {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--body);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-sm);
    padding: 2px 7px;
    white-space: nowrap;
    transition: opacity 0.14s ease, border-color 0.14s ease;
  }
  .mo-custom-k.is-dim {
    opacity: 0.58;
  }
  .mo-custom-k:focus-within {
    opacity: 1;
    border-color: var(--primary);
  }
  .mo-k-input {
    width: 44px;
    height: 21px;
    padding: 0 4px;
    font-size: 11.5px;
    font-weight: 600;
    text-align: center;
    border-radius: 4px;
    border: 1px solid var(--hairline-strong);
    background: var(--surface-card);
    color: var(--ink);
  }
  .mo-day-input {
    width: 38px;
  }
  .mo-bday-status {
    font-size: 10.5px;
    color: var(--good);
    white-space: nowrap;
  }
  .mo-eq-hint {
    font-size: 10.5px;
    color: var(--muted);
    margin-left: auto;
    word-break: break-word;
  }
  .mo-card-totals {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--muted);
    margin-left: auto;
  }
  .mo-ribbon-track {
    height: 7px;
  }
  .mo-member-list {
    display: flex;
    flex-direction: column;
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-md);
    padding: 4px 12px 6px;
  }
  .mo-thead {
    display: grid;
    grid-template-columns: minmax(112px, 1.2fr) minmax(78px, 0.85fr) minmax(78px, 0.85fr) minmax(96px, 1fr) minmax(106px, 1.05fr);
    align-items: center;
    gap: 8px 10px;
    padding: 5px 0 6px;
    border-bottom: 1px solid var(--hairline);
    font-size: 10.5px;
    font-weight: 600;
    color: var(--muted);
  }
  .mo-thead .is-num {
    text-align: right;
  }
  .mo-mrow {
    display: grid;
    grid-template-columns: minmax(112px, 1.2fr) minmax(78px, 0.85fr) minmax(78px, 0.85fr) minmax(96px, 1fr) minmax(106px, 1.05fr);
    align-items: center;
    gap: 8px 10px;
    padding: 8px 0;
    border-top: 1px solid var(--hairline-soft);
    font-variant-numeric: tabular-nums;
  }
  .mo-thead + .mo-mrow {
    border-top: none;
  }
  .mo-mrow.is-idle {
    opacity: 0.68;
  }
  .mo-mcol-who {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
    flex-wrap: wrap;
  }
  .mo-rank {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border-radius: 4px;
    font-size: 10.5px;
    font-weight: 600;
    color: var(--muted);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    flex-shrink: 0;
  }
  .mo-thead + .mo-mrow:not(.is-idle) .mo-rank {
    color: var(--primary);
    background: var(--primary-soft);
    border-color: color-mix(in srgb, var(--primary) 26%, var(--hairline));
  }
  .mo-mob-lbl {
    display: none;
    font-family: var(--font-sans);
    font-size: 10px;
    color: var(--muted);
    margin-bottom: 1px;
  }
  .mo-mcol-pool,
  .mo-mcol-meta {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
    min-width: 0;
    text-align: right;
  }
  .mo-cell-main {
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1.3;
    color: var(--ink);
    white-space: nowrap;
  }
  .mo-mcol-pool.is-claude .mo-cell-main {
    color: var(--primary);
  }
  .mo-mcol-pool.is-zero .mo-cell-main,
  .mo-mcol-meta.is-zero .mo-cell-main {
    font-weight: 500;
    color: var(--muted);
  }
  .mo-cell-sub {
    font-size: 10px;
    line-height: 1.3;
    color: var(--muted);
    white-space: nowrap;
  }
  .mo-mcol-share {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 4px;
    min-width: 0;
  }
  .mo-mini-track {
    width: 100%;
    max-width: 96px;
    height: 4.5px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    overflow: hidden;
  }
  .mo-mini-fill {
    height: 100%;
    border-radius: var(--r-pill);
    transition: width 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .mo-share-val {
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1.15;
    color: var(--ink);
    white-space: nowrap;
  }
  @media (max-width: 680px) {
    .mo-thead {
      display: none;
    }
    .mo-mrow {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 7px 6px;
      padding: 9px 0;
    }
    .mo-mcol-who {
      grid-column: 1 / 3;
      order: 1;
    }
    .mo-mcol-share {
      grid-column: 3;
      order: 2;
      flex-direction: row;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
    }
    .mo-mcol-share .mo-share-val {
      order: 2;
    }
    .mo-mcol-share .mo-mini-track {
      order: 1;
      width: 40px;
    }
    .mo-mcol-pool,
    .mo-mcol-meta {
      order: 3;
      align-items: center;
      text-align: center;
      background: var(--surface-card);
      border: 1px solid var(--hairline-soft);
      border-radius: var(--r-sm);
      padding: 5px 4px;
    }
    .mo-mob-lbl {
      display: block;
    }
  }
  .wk-snap-intro {
    font-size: 12px;
    line-height: 1.5;
    color: var(--body);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    padding: 8px 11px;
    margin-bottom: 12px;
  }
  .wk-snap-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .wk-snap-empty {
    padding: 16px 14px;
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    border: 1px dashed var(--hairline-strong);
    font-size: 12px;
    line-height: 1.55;
    color: var(--muted);
    text-align: center;
  }
  .wk-snap-card {
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    border-radius: var(--r-lg);
    padding: 11px 13px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .wk-snap-card.is-current {
    border-color: color-mix(in srgb, var(--good) 35%, var(--hairline));
    background: color-mix(in srgb, var(--good-bg) 22%, var(--surface-card));
  }
  .wk-snap-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px 10px;
    flex-wrap: wrap;
  }
  .wk-snap-card-title-grp {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .wk-snap-range {
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
  }
  .wk-snap-tot-usd {
    font-size: 11px;
    color: var(--muted);
  }
  .wk-snap-apply-btn {
    margin-left: auto;
    flex-shrink: 0;
  }
  .wk-snap-pools {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .wk-snap-pools.is-single {
    grid-template-columns: minmax(0, 1fr);
  }
  .wk-snap-pool-box {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline-soft);
    border-radius: var(--r-md);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }
  .wk-snap-pool-box.is-empty {
    opacity: 0.78;
  }
  .wk-snap-pool-head-wrap {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .wk-snap-pool-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: nowrap;
    min-width: 0;
  }
  .wk-snap-pool-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
    white-space: nowrap;
  }
  .wk-snap-pool-quota {
    font-size: 11px;
    font-weight: 500;
    color: var(--body);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .wk-snap-pool-sub {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    font-size: 10.5px;
    line-height: 1.35;
    color: var(--muted);
    min-height: 15px;
    font-variant-numeric: tabular-nums;
  }
  .wk-snap-chip {
    white-space: nowrap;
  }
  .wk-snap-sep {
    opacity: 0.6;
  }
  .wk-snap-pool-empty-note {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 56px;
    font-size: 11px;
    color: var(--muted);
  }
  .wk-snap-bar {
    height: 6px;
  }
  .wk-snap-members {
    display: flex;
    flex-direction: column;
  }
  .wk-snap-mrow {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 0;
    border-top: 1px solid var(--hairline-soft);
    font-variant-numeric: tabular-nums;
  }
  .wk-snap-mrow:first-child {
    border-top: none;
    padding-top: 2px;
  }
  .wk-snap-mrow:last-child {
    padding-bottom: 0;
  }
  .wk-snap-mrow-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: nowrap;
    min-width: 0;
    font-size: 11.5px;
    line-height: 1.35;
  }
  .wk-snap-mname {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-weight: 500;
    color: var(--ink);
    min-width: 0;
    flex: 1;
  }
  .wk-snap-mname .dot {
    flex-shrink: 0;
  }
  .wk-snap-mname-txt {
    word-break: break-word;
    min-width: 0;
  }
  .wk-snap-primary {
    white-space: nowrap;
    flex-shrink: 0;
    font-size: 11px;
  }
  .wk-snap-pct {
    font-weight: 600;
    color: var(--ink);
  }
  .wk-snap-pct.is-over {
    color: var(--danger);
  }
  .wk-snap-quota-ref {
    font-weight: 400;
    color: var(--muted);
  }
  .wk-snap-mrow-sub {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: nowrap;
    padding-left: 12px;
    font-size: 10.5px;
    line-height: 1.35;
    min-width: 0;
  }
  .wk-snap-sub-pct {
    color: var(--muted);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wk-snap-mdetail {
    color: var(--muted);
    white-space: nowrap;
    text-align: right;
  }
  @media (min-width: 681px) {
    .wk-snap-pools.is-single .wk-snap-mrow {
      display: grid;
      grid-template-columns: minmax(96px, 1fr) auto auto auto;
      align-items: center;
      gap: 8px 12px;
      padding: 6px 0;
    }
    .wk-snap-pools.is-single .wk-snap-mrow:first-child {
      padding-top: 2px;
    }
    .wk-snap-pools.is-single .wk-snap-mrow-top,
    .wk-snap-pools.is-single .wk-snap-mrow-sub {
      display: contents;
    }
    .wk-snap-pools.is-single .wk-snap-primary,
    .wk-snap-pools.is-single .wk-snap-sub-pct,
    .wk-snap-pools.is-single .wk-snap-mdetail {
      text-align: right;
      justify-self: end;
      padding-left: 0;
    }
  }
  @media (max-width: 680px) {
    .wk-snap-pools {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .quota-unlock-check {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 10px;
    padding: 7px 10px;
    border-radius: var(--r-sm);
    background: var(--warn-bg);
    border: 1px solid color-mix(in srgb, var(--warn) 32%, var(--hairline));
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--ink);
    cursor: pointer;
  }
  .quota-unlock-check input[type="checkbox"] {
    width: 14px;
    height: 14px;
    margin: 0;
    padding: 0;
    flex-shrink: 0;
    accent-color: var(--primary);
    cursor: pointer;
  }
  @media (max-width: 520px) {
    .quota-batch-row {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 7px 8px;
    }
    .quota-batch-range {
      grid-column: 1 / -1;
      order: 3;
    }
  }
  .log-list { display: flex; flex-direction: column; gap: 6px; }
  .log-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 11px;
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    font-size: 12px;
    line-height: 1.45;
  }
  .log-row > div:first-child {
    min-width: 0;
    flex: 1;
    word-break: break-word;
  }
  .log-row .btn {
    flex-shrink: 0;
  }
  .guide-card {
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-md);
    padding: 13px 15px;
    margin-bottom: 10px;
    font-size: 12.5px;
  }
  .code-block {
    margin-top: 8px;
    padding: 8px 11px;
    border-radius: var(--r-md);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    font-size: 11.5px;
    line-height: 1.5;
    min-width: 0;
    white-space: pre-wrap;
    word-break: break-all;
  }
  .gate {
    width: 100%;
    max-width: 400px;
    margin: auto;
    padding: 24px;
    border-radius: var(--r-lg);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
  }
  .msg-line { font-size: 12px; margin-top: 7px; min-height: 16px; }
  .upg-modal-card {
    max-width: 540px;
  }
  .upg-hero {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 12px 14px;
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    margin-bottom: 12px;
  }
  .upg-hero.is-update {
    background: color-mix(in srgb, var(--primary) 7%, var(--canvas-soft));
    border-color: color-mix(in srgb, var(--primary) 30%, var(--hairline));
  }
  .upg-hero.is-latest {
    background: color-mix(in srgb, var(--good) 6%, var(--canvas-soft));
    border-color: color-mix(in srgb, var(--good) 24%, var(--hairline));
  }
  .upg-ver-line {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .upg-ver-arrow {
    color: var(--muted);
    font-weight: 400;
  }
  .upg-ver-new {
    color: var(--primary);
  }
  .upg-hero-sub {
    margin-top: 3px;
    font-size: 11.5px;
    color: var(--muted);
  }
  .upg-hero-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .upg-hero-actions a.btn {
    text-decoration: none;
  }
  .upg-section {
    padding: 12px 14px;
    border-radius: var(--r-md);
    background: var(--surface-card);
    border: 1px solid var(--hairline);
    margin-bottom: 10px;
  }
  .upg-section:last-child {
    margin-bottom: 0;
  }
  .upg-sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 6px;
  }
  .upg-sec-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .upg-sec-desc {
    font-size: 12px;
    line-height: 1.55;
    color: var(--body);
  }
  .upg-cmd-row {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 8px;
    flex-wrap: wrap;
  }
  .upg-cmd-row .code-block {
    flex: 1;
    min-width: 180px;
    margin: 0;
    padding: 7px 10px;
    font-size: 11.5px;
  }
  .upg-deploy-box {
    margin-top: 9px;
    padding: 10px 12px;
    border-radius: var(--r-sm);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .upg-deploy-status {
    margin-top: 9px;
    padding: 9px 11px;
    border-radius: var(--r-sm);
    font-size: 12px;
    line-height: 1.5;
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .upg-deploy-status.show {
    display: flex;
  }
  .upg-deploy-status.is-running {
    background: var(--warn-bg);
    border: 1px solid color-mix(in srgb, var(--warn) 32%, var(--hairline));
    color: var(--ink);
  }
  .upg-deploy-status.is-done {
    background: var(--good-bg);
    border: 1px solid color-mix(in srgb, var(--good) 32%, var(--hairline));
    color: var(--good);
    font-weight: 500;
  }
  .upg-deploy-status.is-err {
    background: var(--danger-bg);
    border: 1px solid color-mix(in srgb, var(--danger) 30%, var(--hairline));
    color: var(--danger);
  }
  .upg-hook-tip {
    margin-top: 9px;
    padding: 9px 11px;
    border-radius: var(--r-sm);
    background: var(--canvas-soft);
    border: 1px dashed var(--hairline-strong);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--body);
  }
  .upg-hook-tip > span {
    flex: 1;
    min-width: 0;
  }
  .upg-hook-tip > button {
    flex-shrink: 0;
  }
  .qtip-card {
    position: fixed;
    top: 0;
    left: 0;
    z-index: 260;
    width: 316px;
    max-width: calc(100vw - 24px);
    padding: 11px 13px;
    border-radius: var(--r-lg);
    background: var(--surface-card);
    border: 1px solid var(--hairline-strong);
    box-shadow: 0 12px 30px rgba(24, 23, 18, .14), 0 2px 6px rgba(24, 23, 18, .06);
    color: var(--ink);
    pointer-events: none;
    opacity: 0;
    transform: translateY(4px) scale(.985);
    transition: opacity .13s ease, transform .13s ease;
    visibility: hidden;
  }
  [data-theme="dark"] .qtip-card {
    box-shadow: 0 14px 36px rgba(0, 0, 0, .52), 0 2px 8px rgba(0, 0, 0, .3);
  }
  .qtip-card.open {
    opacity: 1;
    transform: translateY(0) scale(1);
    visibility: visible;
  }
  .qtip-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--hairline-soft);
  }
  .qtip-title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--ink);
    min-width: 0;
  }
  .qtip-cap-pill {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--body);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    border-radius: var(--r-pill);
    padding: 1px 7px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .qtip-pools {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 9px 0;
  }
  .qtip-pool {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .qtip-pool-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .qtip-pool-name {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--ink);
  }
  .qtip-pool-nums {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    font-size: 11px;
    white-space: nowrap;
  }
  .qtip-pool-val {
    font-weight: 600;
    color: var(--good);
  }
  .qtip-pool-val.warn { color: var(--warn); }
  .qtip-pool-val.over { color: var(--danger); }
  .qtip-pool-val.zero { color: var(--muted); font-weight: 500; }
  .qtip-pool-lim {
    color: var(--muted);
  }
  .qtip-pool-rel {
    font-size: 10px;
    font-weight: 500;
    padding: 0 5px;
    border-radius: var(--r-xs);
    line-height: 1.55;
    background: var(--canvas-soft);
    color: var(--body);
  }
  .qtip-pool-rel.warn {
    background: var(--warn-bg);
    color: var(--warn);
  }
  .qtip-pool-rel.over {
    background: var(--danger-bg);
    color: var(--danger);
  }
  .qtip-pool-rel.ok {
    background: var(--good-bg);
    color: var(--good);
  }
  .qtip-track {
    height: 4px;
    border-radius: var(--r-pill);
    background: var(--surface-strong);
    overflow: hidden;
  }
  .qtip-fill {
    height: 100%;
    border-radius: var(--r-pill);
    background: var(--good);
  }
  .qtip-fill.warn { background: var(--warn); }
  .qtip-fill.over { background: var(--danger); }
  .qtip-summary {
    padding: 9px 0;
    font-size: 11.5px;
    line-height: 1.5;
    color: var(--body);
  }
  .qtip-notes {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding-top: 8px;
    border-top: 1px solid var(--hairline-soft);
  }
  .qtip-note {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    font-size: 11px;
    line-height: 1.45;
    color: var(--muted);
  }
  .qtip-note svg {
    flex-shrink: 0;
    margin-top: 2px;
  }
  .qtip-note.is-warn {
    color: var(--warn);
    background: var(--warn-bg);
    border-radius: var(--r-sm);
    padding: 5px 7px;
  }
  .qtip-note.is-danger {
    color: var(--danger);
    background: var(--danger-bg);
    border-radius: var(--r-sm);
    padding: 5px 7px;
  }
  .toast {
    position: fixed;
    top: 18px;
    left: 50%;
    transform: translate(-50%, -10px);
    z-index: 220;
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: calc(100vw - 24px);
    padding: 8px 14px;
    border-radius: var(--r-pill);
    background: var(--ink);
    color: var(--canvas);
    border: 1px solid var(--hairline-strong);
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1.4;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.16s ease, transform 0.16s ease;
    white-space: normal;
  }
  .toast.show {
    opacity: 1;
    transform: translate(-50%, 0);
  }
  .toast-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #34b385;
    flex-shrink: 0;
  }
  .toast.err .toast-dot { background: #f05277; }

  /* Subtle Cursor-Style Loading & Tab Transition Animations */
  .top-progress {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 2px;
    z-index: 999;
    pointer-events: none;
    overflow: hidden;
    opacity: 0;
    transition: opacity 0.2s ease;
  }
  .top-progress.active { opacity: 1; }
  .top-progress-bar {
    position: absolute;
    inset: 0 auto 0 0;
    width: 42%;
    background: linear-gradient(90deg, transparent 0%, var(--primary) 45%, #ff864c 70%, transparent 100%);
    transform: translateX(-110%);
    animation: agf-progress-glide 1.05s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }
  .top-progress.finishing .top-progress-bar {
    width: 100%;
    animation: none;
    transform: translateX(0);
    background: var(--primary);
    transition: transform 0.16s ease-out;
  }
  @keyframes agf-progress-glide {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(340%); }
  }
  @keyframes agf-shimmer {
    0% { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }
  @keyframes agf-pane-in {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes agf-chart-pop {
    from { opacity: 0.35; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .skel {
    display: inline-block;
    border-radius: 5px;
    background: linear-gradient(90deg, var(--surface-strong) 25%, var(--canvas-soft) 50%, var(--surface-strong) 75%);
    background-size: 240% 100%;
    animation: agf-shimmer 1.35s ease-in-out infinite;
    vertical-align: middle;
  }
  .shell.is-fetching .kpi-val,
  .shell.is-fetching .kpi-sub,
  .shell.is-fetching #memberRows,
  .shell.is-fetching #hourlyChart,
  .shell.is-fetching #modelList,
  .shell.is-fetching #shareRibbon {
    opacity: 0.56;
    transition: opacity 0.14s ease;
  }
  .kpi-val, .kpi-sub, #memberRows, #hourlyChart, #modelList, #shareRibbon {
    transition: opacity 0.18s ease;
  }
  .agf-reveal {
    animation: agf-pane-in 0.19s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .svg-chart.chart-pop {
    animation: agf-chart-pop 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .panel-card { position: relative; }
  .panel-load-line {
    position: absolute;
    top: 0;
    left: 1px;
    right: 1px;
    height: 2px;
    border-radius: var(--r-lg) var(--r-lg) 0 0;
    overflow: hidden;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.16s ease;
  }
  .shell.is-fetching .panel-load-line { opacity: 1; }
  .panel-load-line::after {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 38%;
    background: linear-gradient(90deg, transparent, var(--primary), transparent);
    animation: agf-progress-glide 1.1s ease-in-out infinite;
  }
  .inline-spin {
    display: inline-block;
    width: 12px;
    height: 12px;
    border-radius: 50%;
    border: 1.6px solid var(--hairline-strong);
    border-top-color: var(--primary);
    animation: agf-spin 0.65s linear infinite;
    flex-shrink: 0;
    vertical-align: -1.5px;
  }
  .btn.btn-loading {
    pointer-events: none;
    opacity: 0.84;
  }
  .btn.btn-loading::before {
    content: "";
    display: inline-block;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    border: 1.6px solid currentColor;
    border-right-color: transparent;
    animation: agf-spin 0.65s linear infinite;
    flex-shrink: 0;
  }
  .admin-loading-box {
    display: none;
    align-items: center;
    justify-content: center;
    flex-direction: column;
    gap: 10px;
    height: 100%;
    min-height: 240px;
    color: var(--muted);
    font-size: 12.5px;
  }
  .admin-loading-box.show { display: flex; }
  .admin-loading-box .inline-spin {
    width: 18px;
    height: 18px;
    border-width: 2px;
  }
  .detail-skel-wrap {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 2px 0;
  }
  .detail-skel-head {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 11.5px;
    color: var(--muted);
  }
  /* Master Subscription Quota compact KPI meters & admin gauges */
  .mq-tier-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 600;
    background: var(--primary-soft);
    color: var(--primary);
    letter-spacing: 0.01em;
  }
  .mq-bars {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin-top: 2px;
  }
  .mq-row {
    display: grid;
    grid-template-columns: 66px minmax(0, 1fr) minmax(0, 1fr);
    align-items: center;
    gap: 12px;
    font-size: 11px;
  }
  .mq-fam {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-weight: 600;
    color: var(--body);
    white-space: nowrap;
  }
  .fam-ico {
    display: block;
    flex-shrink: 0;
  }
  .mq-slot {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .mq-slot-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 2px 4px;
    flex-wrap: nowrap;
    white-space: nowrap;
    font-size: 10.5px;
    line-height: 1.25;
    color: var(--muted);
  }
  .mq-slot-top strong { font-weight: 600; color: var(--ink); margin-left: auto; }
  .mq-slot-top strong.ok { color: var(--good); }
  .mq-slot-top strong.low { color: var(--warn); }
  .mq-slot-top strong.limited { color: var(--danger); }
  .mq-track {
    height: 4px;
    border-radius: 999px;
    background: var(--surface-strong);
    overflow: hidden;
  }
  .mq-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--good);
    transition: width .32s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .mq-fill.low { background: var(--warn); }
  .mq-fill.limited { background: var(--danger); }
  .mq-fill.disabled { background: var(--muted); opacity: 0.45; }
  .mq-slot-top strong.disabled { color: var(--muted); }
  .mq-sub {
    display: flex;
    flex-direction: column;
    gap: 3px;
    margin-top: 2px;
    padding-top: 6px;
    border-top: 1px solid var(--hairline-soft);
    font-size: 11px;
    line-height: 1.35;
  }
  .mq-sub-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 3px 10px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .mq-sub-acct {
    color: var(--body);
    font-weight: 500;
    min-width: 0;
    word-break: break-all;
  }
  .mq-sub-item {
    color: var(--muted);
    white-space: nowrap;
  }
  .mq-sub-item.warn { color: var(--warn); }
  .mq-sub-item.danger { color: var(--danger); }
  .mq-admin-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
    margin-bottom: 12px;
  }
  .mq-gauge-card {
    padding: 10px 12px;
    border-radius: var(--r-md);
    background: var(--canvas-soft);
    border: 1px solid var(--hairline);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .mq-gauge-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 4px 8px;
    flex-wrap: wrap;
    font-size: 11.5px;
    line-height: 1.35;
    color: var(--muted);
  }
  .mq-gauge-val {
    font-size: 20px;
    font-weight: 500;
    letter-spacing: -0.02em;
    color: var(--ink);
  }
  .mq-gauge-val.ok { color: var(--good); }
  .mq-gauge-val.low { color: var(--warn); }
  .mq-gauge-val.limited { color: var(--danger); }
  .mq-refresh-row { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin:20px 0 10px; }
  #quotaRefreshState:not(:empty) { margin:0 0 10px; line-height:1.6; font-size:12px; color:var(--muted); }
  .mq-window-info { font-size:11.5px; color:var(--muted); line-height:1.5; }
  .mq-window-info.warn, .mq-slot .mq-warn, #quotaRefreshState.warn { color:var(--warn); }
  #quotaRefreshState.done { color:var(--good); }
  #masterCliCmd { min-width:0; overflow-wrap:anywhere; white-space:pre-wrap; }
  @keyframes agf-field-flash {
    0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--primary) 42%, transparent); border-color: var(--primary); }
    45% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--primary) 26%, transparent); border-color: var(--primary); }
    100% { box-shadow: 0 0 0 0 transparent; }
  }
  .field-flash {
    animation: agf-field-flash 1.15s ease-out;
  }
  @media (prefers-reduced-motion: reduce) {
    .top-progress-bar, .panel-load-line::after, .skel, .inline-spin,
    .btn.btn-loading::before, .seg-group button.is-tab-loading::after,
    .range-trigger.is-tab-loading::after, .range-picker.open .range-popover,
    .icon-refresh.spinning svg, .tab-pane.active, .agf-reveal, .svg-chart.chart-pop, .field-flash {
      animation: none !important;
    }
    .agf-switch-track, .agf-switch-thumb, .adv-details > summary::after, .rules-note-toggle::after {
      transition: none !important;
    }
  }

  @media (max-width: 1240px) {
    .topbar { padding: 8px 16px; flex-wrap: wrap; }
  }
  @media (max-width: 1039px) {
    html, body { height: auto; min-height: 100%; }
    body { overflow-x: hidden; overflow-y: auto; }
    .topbar { height: auto; padding: 10px 14px; flex-wrap: wrap; }
    .shell { flex: none; height: auto; min-height: auto; overflow: visible; padding: 12px 14px 20px; }
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .workspace-grid { flex: none; grid-template-columns: minmax(0, 1fr); min-height: auto; }
    .telemetry-col { grid-template-rows: auto auto auto; min-height: auto; }
    .panel-card { min-height: auto; max-width: 100%; overflow: hidden; }
    .panel-body { overflow: visible; min-height: auto; }
    .table-wrap { flex: none; overflow-x: auto; -webkit-overflow-scrolling: touch; max-width: 100%; }
    .svg-wrap { min-height: 112px; }
    .svg-chart { max-height: 150px; }
    .detail-grid { grid-template-columns: minmax(0, 1fr); }
    .settings-modal { flex-direction: column; height: 90vh; height: 90dvh; max-height: 90dvh; }
    .settings-modal.is-locked { height: auto; max-height: 90vh; max-height: 90dvh; }
    .settings-modal:not(.is-locked) .settings-sidebar {
      width: 100%;
      border-right: none;
      border-bottom: 1px solid var(--hairline);
      padding: 10px 12px 8px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px 10px;
    }
    .sidebar-main { display: contents; }
    .sidebar-head {
      grid-column: 1;
      grid-row: 1;
      display: flex;
      align-items: baseline;
      gap: 4px 8px;
      flex-wrap: wrap;
      padding: 0 2px;
      margin-bottom: 0;
      border-bottom: none;
    }
    .sidebar-sub { margin-top: 0; }
    .sidebar-foot {
      grid-column: 2;
      grid-row: 1;
      flex-direction: row;
      align-items: center;
      gap: 6px;
      padding-top: 0;
      border-top: none;
      justify-self: end;
    }
    .sidebar-lock-btn {
      width: auto;
      height: 26px;
      padding: 0 9px;
      font-size: 11.5px;
    }
    .sidebar-ver { display: none; }
    .sidebar-nav {
      grid-column: 1 / -1;
      grid-row: 2;
      flex-direction: row;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-x;
      padding-bottom: 2px;
    }
    .sidebar-nav button { width: auto; white-space: nowrap; flex-shrink: 0; padding: 5px 10px; font-size: 12.5px; }
  }
  @media (max-width: 640px) {
    .topbar { padding: 8px 12px; gap: 6px 8px; }
    .brand-cluster { width: 100%; gap: 6px; row-gap: 6px; flex-wrap: wrap; }
    .brand-title { font-size: 14px; white-space: normal; overflow-wrap: break-word; max-width: calc(100% - 30px); }
    .version-pill { display: none; }
    .version-pill.has-update { display: inline-flex; height: 22px; padding: 0 7px; font-size: 10.5px; gap: 4px; }
    .ver-cur-from { display: none; }
    .ver-up-arr { display: inline; margin-right: 1px; }
    .sync-pill { margin-left: auto; height: 24px; padding: 0 4px 0 7px; font-size: 10.5px; flex-shrink: 0; }
    .header-controls { width: 100%; gap: 6px; }
    .range-picker { flex: 1 1 auto; min-width: 0; }
    .range-trigger { width: 100%; justify-content: space-between; padding: 0 8px; font-size: 12px; height: 28px; }
    .seg-group { height: 28px; }
    .seg-group button { padding: 0 8px; font-size: 11.5px; }
    .header-actions {
      right: 10px;
      bottom: calc(10px + env(safe-area-inset-bottom, 0px));
      gap: 6px;
    }
    .dock-group { padding: 4px; gap: 3px; }
    .header-actions .dock-btn { width: 34px; height: 34px; }
    .header-actions .dock-btn-primary { width: 42px; height: 42px; }
    .shell { padding: 10px 10px calc(20px + env(safe-area-inset-bottom, 0px)); gap: 8px; }
    .kpi-grid { grid-template-columns: minmax(0, 1fr); gap: 8px; }
    .kpi-card { padding: 11px 13px; }
    .kpi-val { font-size: 22px; }
    .mq-row { grid-template-columns: 64px minmax(0, 1fr) minmax(0, 1fr); gap: 10px; }
    .panel-head { padding: 9px 12px; }
    .ribbon-strip { padding: 8px 12px; }
    .legend-list { gap: 4px 10px; font-size: 11px; }
    .panel-body { padding: 10px 12px; }
    .svg-wrap { min-height: 132px; }
    .foot { font-size: 10.5px; gap: 4px 8px; padding-right: 54px; }
    .foot > span:last-child { margin-left: 0; }

    /* Mobile Member Ledger: Stacked Touch Cards (Zero Horizontal Overflow) */
    .table-wrap { overflow-x: visible; }
    table, tbody { display: block; width: 100%; min-width: 0; }
    thead { display: none; }
    tr:not(.member-row):not(.detail-row) { display: block; width: 100%; }
    tr:not(.member-row):not(.detail-row) td { display: block; width: 100%; }
    tr.member-row {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px 6px;
      padding: 11px 12px;
      border-bottom: 1px solid var(--hairline-soft);
    }
    tr.member-row.is-me { box-shadow: inset 2.5px 0 0 var(--primary); }
    tr.member-row.is-me td:first-child { box-shadow: none; }
    tr.member-row.is-expanded { background: var(--canvas-soft); border-bottom-color: transparent; }
    tr.member-row td {
      display: block;
      padding: 0;
      border: none;
      background: transparent !important;
      min-width: 0;
    }
    tr.member-row td:nth-child(1) { grid-column: 1 / -1; }
    tr.member-row td:nth-child(2) { grid-column: 1 / -1; }
    tr.member-row td:nth-child(2) .meter-box { min-width: 0; width: 100%; }
    tr.member-row td:nth-child(3),
    tr.member-row td:nth-child(4),
    tr.member-row td:nth-child(5) {
      background: var(--canvas-soft) !important;
      border: 1px solid var(--hairline-soft);
      border-radius: var(--r-sm);
      padding: 6px 5px;
      text-align: center;
    }
    tr.member-row.is-expanded td:nth-child(3),
    tr.member-row.is-expanded td:nth-child(4),
    tr.member-row.is-expanded td:nth-child(5) {
      background: var(--surface-card) !important;
    }
    tr.member-row td .spend-cell { font-size: 13px; }
    tr.member-row td .model-cell-main { font-size: 11.5px; line-height: 1.25; }
    tr.member-row td .sub-cell { font-size: 10px; justify-content: center; }
    tr.detail-row { display: block; width: 100%; background: var(--canvas-soft); border-bottom: 1px solid var(--hairline); }
    tr.detail-row td { display: block; width: 100%; padding: 2px 10px 12px; border: none; }
    .detail-grid { grid-template-columns: minmax(0, 1fr); gap: 8px; }
    .d7-stat-val { font-size: 10.5px; }

    /* Mobile Modals & Date Picker */
    .overlay { padding: 8px; align-items: flex-end; }
    .settings-modal { width: 100%; height: 92vh; height: 92dvh; max-height: 92dvh; border-radius: var(--r-lg); }
    .settings-modal.is-locked { width: 100%; height: auto; max-height: 90vh; max-height: 90dvh; }
    .settings-body { padding: 12px 14px calc(20px + env(safe-area-inset-bottom, 0px)); }
    .settings-header { padding: 10px 14px; }
    .mq-admin-grid { grid-template-columns: minmax(0, 1fr); }
    .row-2, .row-3 { grid-template-columns: minmax(0, 1fr); }
    .settings-grid-general { grid-template-columns: minmax(0, 1fr); }
    .policy-grid { grid-template-columns: minmax(0, 1fr); }
    .setting-row-access, .setting-row-pricing { flex-direction: column; align-items: stretch; gap: 9px; }
    .seg-pick { width: 100%; }
    .seg-pick-btn { flex: 1; text-align: center; }
    .rules-save-bar {
      bottom: calc(-20px - env(safe-area-inset-bottom, 0px));
      margin: 14px -14px calc(-20px - env(safe-area-inset-bottom, 0px));
      padding: 10px 14px calc(10px + env(safe-area-inset-bottom, 0px));
    }
    .range-picker.open .range-popover {
      left: 0;
      right: auto;
      flex-direction: column;
      width: min(330px, calc(100vw - 24px));
    }
    .range-presets { width: 100%; border-right: none; border-bottom: 1px solid var(--hairline); flex-direction: row; flex-wrap: wrap; }
    .range-presets-title { width: 100%; }
    .range-presets button { width: auto; }
  }`;
