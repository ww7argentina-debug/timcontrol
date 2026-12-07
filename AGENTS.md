# WANG Control — Permanent Project & UI Engineering Rules

## 1. Zero-Jitter Fixed-Dimension UI Standard (MANDATORY)
- **Never allow live-updating UI elements to resize or shift sibling controls.**
- Every dynamic pill, badge, progress card, toast, toolbar button, or table column whose text/numbers change at runtime MUST use:
  - Explicit fixed `width` / `height` (or fixed CSS Grid column tracks like `grid-template-columns: 166px 1fr 108px`);
  - `font-variant-numeric: tabular-nums` for all numbers (ms, fps, %, bytes, speeds, ETA, version numbers, counts);
  - `white-space: nowrap; overflow: hidden; text-overflow: ellipsis;` on dynamic titles and filenames;
  - `table-layout: fixed` with fixed metadata/action column widths on tables.
- Examples already enforced and never to be regressed:
  - Top toolbar network pill (`.badge-net-pill.with-fps` `152px`, `.compact` `96px`) + fixed internal RTT/FPS slots;
  - Toolbar controls (`.toolbar-select-quality` `96px`, `.zoom-trigger-btn` `78px`, `.toolbar-btn-codec` `54px`, `.toolbar-btn-keymap` `68px`, `.toolbar-btn-upgrade` `68px`);
  - Transfer progress cards (`.transfer-card` `448×112px`, `.file-transfer-card` `100%×112px`, `.drop-toast` `396px` width, fixed 3-column stats grid);
  - File manager uploads MUST insert each finished file into the directory list immediately upon completion instead of waiting for the full batch.

## 2. Branding & Internal Identifiers
- Visible UI branding everywhere (Mac & Windows): **`WANG Control`** (icon shows `WANG control`).
- Canonical identifiers (as of `v1.0.0`, repo `wwintj/wangcontrol`): `WangControl.app`, `com.wangcontrol.desktop`, `WangControlAgent`, `wangcontrol-agent` / `wangcontrol-relay` / `wangcontrol-ctl`, `/etc/wangcontrol/`, `C:\ProgramData\WangControl\`, and `wangcontrol_*` storage keys (with automatic zero-loss read/copy migration from legacy `TimControl` / `timcontrol_*` paths, and E2EE wire handshake magic preserved for seamless cross-version upgrades).
- Never show `GitHub`, repository owner/name, or `Token` copy in user-facing UI (this is a private personal app; background auto-update config stays silent).
- Preserve macOS 15 Sequoia `LC_UUID` patching + network entitlements re-signing in `desktop/scripts/after-pack.cjs`.

## 3. Modal & Dialog Dismissal Standard (MANDATORY)
- **NEVER close modals or dialogs when clicking outside on the backdrop/overlay (or accidentally pressing `Escape`).**
- Every modal/dialog MUST have an explicit top-right `X` close button (and explicit `取消` action button where applicable); only clicking those explicit close controls (or completing the form action) may dismiss the modal.
- Lightweight ephemeral popovers/context menus (e.g. right-click menu, dropdown selector) may still close on outside click, but all modal windows / form dialogs / confirmation dialogs MUST strictly forbid backdrop click-to-close.

