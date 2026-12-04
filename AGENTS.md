# PrintFlow Workspace Agent Rules

## Build & Dev Workflow
- **Never auto-run slow Rust/Tauri commands**: Do NOT automatically run `cargo check`, `cargo test`, `cargo build`, or start `npm run tauri dev` in the background unless the user explicitly asks for them.
- **Manual local dev startup**: After completing code edits, hand off directly so the user can run `npm run tauri dev` manually in their local terminal.
- **Clean processes**: Never leave orphaned `vite`, `tauri`, `rustup`, `cargo`, or `app.exe` background processes holding port `5173` or `.cargo-target` locks.
- **Fast checks only**: When verification is needed, prefer fast frontend checks (`npx.cmd tsc -b --pretty false` or targeted Vitest runs) and avoid slow background tasks.

## Windows Shell & Tooling Notes
- Node.js 24 is located at `E:\SoftWare\nodejs\nvm\v24.14.0`; prepend to `$env:Path` when missing and invoke `npm.cmd` / `npx.cmd` instead of `.ps1` shims.
- PowerShell 5.1 does not support `&&`; use `;` or `; if ($LASTEXITCODE -eq 0) { ... }`.
- Run Vitest with `--pool=threads` on Windows to avoid worker pool hangs.

## Frontend & Architecture Conventions
- **React 19 + Ant Design v5**: Do not use static `Modal.success` / `Modal.error` / `Modal.confirm` (they silently fail to render in React 19); use declarative `<Modal>` components and `message.useMessage()`.
- **UI consistency**: Follow `docs/UI_GUIDELINES.md` (`ModulePage` layout, shared spacing, and typography).
- **Config & secrets**: Never print or commit credentials from `printflow-data/config.toml`. Shared mode uses MySQL + SMB file storage (`SVGhistory` and sibling `imposition-tasks`), supporting `[dev]` / `[prod]` section aliases.
