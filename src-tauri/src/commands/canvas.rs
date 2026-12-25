use crate::{AppState, canvas};
use tauri::{AppHandle, Emitter, Listener, Manager, State};

#[tauri::command]
pub fn canvas_read(state: State<AppState>, id: String) -> Result<canvas::Read, String> {
    let conn = state.db.lock();
    canvas::read(&conn, &id).map_err(super::conn_command_err(&conn))
}

#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum CanvasWrite {
    Saved(canvas::Saved),
    Conflict { conflict: i64 },
}

#[tauri::command]
pub async fn canvas_save(
    app: AppHandle,
    id: String,
    expected: i64,
    document: serde_json::Value,
    attachments: Vec<canvas::Attachment>,
    checkpoint: bool,
    keep_attachments: Vec<String>,
) -> Result<CanvasWrite, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let attachments = canvas::prepare_attachments(attachments)
            .map_err(super::command_err(crate::interface_language::for_app(&app)))?;
        let state = app.state::<AppState>();
        let conn = state.db.lock();
        let revision =
            canvas::revision_for_save(&conn, &id).map_err(super::conn_command_err(&conn))?;
        if revision != expected {
            return Ok(CanvasWrite::Conflict { conflict: revision });
        }
        let result = canvas::save(
            &conn, &id, expected, document, attachments, checkpoint, &keep_attachments,
        ).map_err(super::conn_command_err(&conn))?;
        super::chat::reindex_note_content(&conn, &id);
        Ok(CanvasWrite::Saved(result))
    })
    .await
    .map_err(super::err)?
}

#[tauri::command]
pub async fn canvas_attachment(
    app: AppHandle,
    id: String,
    attachment_id: String,
) -> Result<canvas::Attachment, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let conn = state.db.lock();
        canvas::attachment(&conn, &id, &attachment_id).map_err(super::conn_command_err(&conn))
    })
    .await
    .map_err(super::err)?
}

/// Backend summaries can start without going through a Note toolbar.
/// The frontend keeps failed drafts after navigation and confirms only a saved draft.
pub(crate) async fn confirm_canvas_saved(app: &AppHandle, id: &str) -> bool {
    let is_canvas = canvas::exists(&app.state::<AppState>().db.lock(), id).unwrap_or(true);
    !is_canvas || request_flush(app, Some(id)).await
}

pub(crate) async fn request_flush(app: &AppHandle, id: Option<&str>) -> bool {
    if app.get_webview_window("main").is_none() {
        return true;
    }
    let token = uuid::Uuid::new_v4().to_string();
    let event = format!("canvas-flush-{token}");
    let (send, receive) = tokio::sync::oneshot::channel();
    let listener = app.once(event, move |event| {
        let _ = send.send(event.payload() == "true");
    });
    let request = if id.is_some() {
        "canvas-flush-request"
    } else {
        "canvas-flush-all-request"
    };
    let sent = app.emit(request, serde_json::json!({ "id": id, "token": token }));
    let confirmed = sent.is_ok()
        && matches!(
            tokio::time::timeout(std::time::Duration::from_secs(4), receive).await,
            Ok(Ok(true))
        );
    app.unlisten(listener);
    confirmed
}
