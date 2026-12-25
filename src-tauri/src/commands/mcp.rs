//! The one command the MCP integration needs from the app (#172): where the
//! server binary actually is.
//!
//! Everything else about the integration is a plain setting (`mcp_enabled`, read
//! by the server process itself) — but the client config snippet Settings offers
//! has to name a real path, and that path differs between a bundled `.app` and a
//! `cargo`/`tauri dev` build. Computing it in the frontend would mean the frontend
//! knowing how macOS lays out a bundle.

use super::err;
use tauri::AppHandle;

/// Absolute path to the `humla-mcp` executable, resolved next to the running
/// binary — `Humla.app/Contents/MacOS/humla-mcp` in a bundle, and `target/debug/
/// humla-mcp` under `tauri dev`, which is what makes the snippet in Settings
/// copyable during development too.
///
/// The standalone server opens the regular library. Alternate bundles must
/// not offer its setup command, even if a stale binary is present.
#[tauri::command]
pub fn mcp_server_path(app: AppHandle) -> Result<Option<String>, String> {
    if app.config().identifier != crate::mcp::BUNDLE_ID {
        return Ok(None);
    }
    let exe = std::env::current_exe().map_err(err)?;
    let dir = exe.parent().ok_or_else(|| "no parent directory".to_string())?;
    dir.join("humla-mcp")
        .to_str()
        .map(|path| Some(path.to_owned()))
        .ok_or_else(|| "non-utf8 path".to_string())
}
