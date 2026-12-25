use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::Cursor,
};

pub const EMPTY: &str = r#"{"version":1,"boxes":[]}"#;
const MAX_COORD: i64 = 32_768;
const MAX_WIDTH: i64 = 4_096;
const MAX_IMAGE: usize = 20_000_000;
const MAX_RETAINED: i64 = 200_000_000;
const MAX_PIXELS: u64 = 40_000_000;

#[derive(Serialize, Deserialize)]
pub struct Document {
    version: u32,
    boxes: Vec<CanvasBox>,
}

#[derive(Serialize, Deserialize)]
struct CanvasBox {
    id: String,
    x: i64,
    y: i64,
    width: i64,
    #[serde(rename = "zIndex")]
    z_index: i64,
    #[serde(flatten)]
    content: Content,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Content {
    Text {
        html: String,
        width_mode: WidthMode,
    },
    Image {
        height: i64,
        pixel_width: i64,
        pixel_height: i64,
        attachment_id: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum WidthMode {
    Auto,
    Manual,
}

#[derive(Serialize, Deserialize)]
pub struct Attachment {
    id: String,
    mime: String,
    data: String,
}

#[derive(Serialize)]
pub struct Read {
    revision: i64,
    document: Option<Document>,
}

#[derive(Serialize)]
pub struct Saved {
    revision: i64,
    body: String,
}

pub fn exists(conn: &Connection, id: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM note_canvases WHERE note_id = ?1)",
        [id],
        |r| r.get(0),
    )?)
}

fn require_personal(conn: &Connection, id: &str, editing: bool) -> Result<()> {
    let note = crate::db::get_note(conn, id)?;
    ensure!(
        note.workspace_id.is_empty() && (!editing || note.deleted_at.is_none()),
        "Canvas note is not editable here"
    );
    Ok(())
}

fn stored(conn: &Connection, id: &str) -> Result<(i64, i64, String)> {
    Ok(conn.query_row(
        "SELECT version, revision, document_json FROM note_canvases WHERE note_id = ?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?)
}

fn clean_html(html: &str) -> String {
    let mut builder = ammonia::Builder::default();
    builder.tags(HashSet::from([
        "p",
        "br",
        "strong",
        "em",
        "s",
        "code",
        "pre",
        "blockquote",
        "hr",
        "h1",
        "h2",
        "h3",
        "h4",
        "ul",
        "ol",
        "li",
        "table",
        "tbody",
        "tr",
        "th",
        "td",
        "u",
        "mark",
        "label",
        "span",
        "div",
        "input",
    ]));
    builder.generic_attributes(HashSet::new());
    builder.tag_attributes(HashMap::from([
        ("ol", HashSet::from(["start"])),
        ("th", HashSet::from(["colspan", "rowspan", "colwidth"])),
        ("td", HashSet::from(["colspan", "rowspan", "colwidth"])),
        ("ul", HashSet::from(["data-type"])),
        ("li", HashSet::from(["data-type", "data-checked"])),
        ("input", HashSet::from(["type", "checked", "disabled"])),
    ]));
    builder.attribute_filter(|tag, attr, value| {
        let valid = match (tag, attr) {
            (_, "start" | "colspan" | "rowspan") => value.parse::<u16>().is_ok_and(|n| n <= 1024),
            (_, "colwidth") => value
                .split(',')
                .all(|p| p.parse::<u16>().is_ok_and(|n| n <= 4096)),
            ("ul", "data-type") => value == "taskList",
            ("li", "data-type") => value == "taskItem",
            ("li", "data-checked") => matches!(value, "true" | "false"),
            ("input", "type") => value == "checkbox",
            ("input", "checked" | "disabled") => true,
            _ => false,
        };
        valid.then(|| value.into())
    });
    builder.clean(html).to_string()
}

fn parse(json: &str) -> Option<Document> {
    let mut document: Document = serde_json::from_str(json).ok()?;
    if document.version != 1 {
        return None;
    }
    for item in &mut document.boxes {
        if let Content::Text { html, .. } = &mut item.content {
            *html = clean_html(html);
        }
    }
    Some(document)
}

impl Document {
    fn validate(&self, conn: &Connection, note_id: &str, previous: &Document) -> Result<()> {
        ensure!(
            self.version == 1 && self.boxes.len() <= 512,
            "Unsupported canvas document"
        );
        let mut ids = HashSet::new();
        for item in &self.boxes {
            ensure!(
                uuid::Uuid::parse_str(&item.id).is_ok() && ids.insert(&item.id),
                "Invalid canvas box ID"
            );
            ensure!(
                (0..=MAX_COORD).contains(&item.x)
                    && (0..=MAX_COORD).contains(&item.y)
                    && (1..=MAX_WIDTH).contains(&item.width)
                    && (0..=1023).contains(&item.z_index),
                "Invalid canvas geometry"
            );
            if let Content::Image {
                height,
                pixel_width,
                pixel_height,
                attachment_id,
            } = &item.content
            {
                let dimensions: Option<(i64, i64)> = conn
                    .query_row(
                        "SELECT width, height FROM note_attachments WHERE note_id = ?1 AND id = ?2",
                        params![note_id, attachment_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let matching = |doc: &Document| {
                    doc.boxes.iter().any(|item| {
                    matches!(&item.content, Content::Image { attachment_id: id, pixel_width: w, pixel_height: h, .. }
                        if id == attachment_id && w == pixel_width && h == pixel_height)
                })
                };
                // Keep an existing missing attachment as a placeholder. New references must own bytes.
                ensure!(
                    dimensions.map_or_else(
                        || matching(previous),
                        |size| size == (*pixel_width, *pixel_height)
                    ),
                    "Invalid canvas attachment reference"
                );
                ensure!(
                    (1..=MAX_COORD).contains(pixel_width) && (1..=MAX_COORD).contains(pixel_height),
                    "Invalid image dimensions"
                );
                let expected = ((*pixel_height as f64 * item.width as f64 / *pixel_width as f64)
                    .round() as i64)
                    .max(1);
                ensure!(
                    *height > 0 && *height <= MAX_COORD && *height == expected,
                    "Invalid image box size"
                );
            }
        }
        Ok(())
    }

    fn body(&self) -> String {
        self.boxes
            .iter()
            .filter_map(|item| match &item.content {
                Content::Text { html, .. }
                    if !crate::html_text::html_to_text(html).trim().is_empty() =>
                {
                    Some(html.as_str())
                }
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("<p></p>\n")
    }

    fn attachment_ids(&self) -> impl Iterator<Item = &str> {
        self.boxes.iter().filter_map(|item| match &item.content {
            Content::Image { attachment_id, .. } => Some(attachment_id.as_str()),
            _ => None,
        })
    }
}

pub fn read(conn: &Connection, id: &str) -> Result<Read> {
    require_personal(conn, id, false)?;
    let (version, revision, json) = stored(conn, id)?;
    Ok(Read {
        revision,
        document: if version == 1 { parse(&json) } else { None },
    })
}

pub struct PreparedAttachment {
    id: String,
    mime: String,
    width: u32,
    height: u32,
    bytes: Vec<u8>,
}

pub fn prepare_attachments(attachments: Vec<Attachment>) -> Result<Vec<PreparedAttachment>> {
    ensure!(
        attachments
            .iter()
            .map(|item| item.data.len())
            .sum::<usize>()
            <= (MAX_RETAINED as usize).div_ceil(3) * 4 + 2048,
        "Image limit exceeded"
    );
    attachments.into_iter().map(prepare_image).collect()
}

fn prepare_image(item: Attachment) -> Result<PreparedAttachment> {
    ensure!(uuid::Uuid::parse_str(&item.id).is_ok(), "Invalid image ID");
    ensure!(
        item.data.len() <= MAX_IMAGE.div_ceil(3) * 4,
        "Image is too large"
    );
    let bytes = STANDARD.decode(item.data)?;
    ensure!(bytes.len() <= MAX_IMAGE, "Image limit exceeded");
    let format = match item.mime.as_str() {
        "image/png" => image::ImageFormat::Png,
        "image/jpeg" => image::ImageFormat::Jpeg,
        _ => anyhow::bail!("Unsupported canvas image"),
    };
    ensure!(
        image::guess_format(&bytes)? == format,
        "Image type mismatch"
    );
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_COORD as u32);
    limits.max_image_height = Some(MAX_COORD as u32);
    limits.max_alloc = Some(384_000_000);
    let reader = || {
        let mut reader = image::ImageReader::with_format(Cursor::new(&bytes), format);
        reader.limits(limits.clone());
        reader
    };
    let (width, height) = reader().into_dimensions()?;
    ensure!(
        u64::from(width) * u64::from(height) <= MAX_PIXELS,
        "Image has too many pixels"
    );
    reader().decode()?;
    Ok(PreparedAttachment {
        id: item.id,
        mime: item.mime,
        width,
        height,
        bytes,
    })
}

pub fn attachment(conn: &Connection, id: &str, attachment_id: &str) -> Result<Attachment> {
    require_personal(conn, id, false)?;
    Ok(conn.query_row(
        "SELECT mime_type, data FROM note_attachments WHERE note_id = ?1 AND id = ?2",
        params![id, attachment_id],
        |r| {
            Ok(Attachment {
                id: attachment_id.to_owned(),
                mime: r.get(0)?,
                data: STANDARD.encode(r.get::<_, Vec<u8>>(1)?),
            })
        },
    )?)
}

pub fn revision_for_save(conn: &Connection, id: &str) -> Result<i64> {
    require_personal(conn, id, true)?;
    let (version, revision, json) = stored(conn, id)?;
    ensure!(
        version == 1 && parse(&json).is_some(),
        "Unsupported canvas document"
    );
    Ok(revision)
}

pub fn save(
    conn: &Connection,
    id: &str,
    expected: i64,
    raw: serde_json::Value,
    attachments: Vec<PreparedAttachment>,
    checkpoint_before_save: bool,
    keep_attachments: &[String],
) -> Result<Saved> {
    let tx = conn.unchecked_transaction()?;
    require_personal(&tx, id, true)?;
    let (version, revision, old) = stored(&tx, id)?;
    ensure!(version == 1, "Unsupported canvas document");
    let previous = parse(&old).ok_or_else(|| anyhow::anyhow!("Unsupported canvas document"))?;
    ensure!(revision == expected, "Stale canvas revision");
    let json = serde_json::to_string(&raw)?;
    ensure!(json.len() <= 2_000_000, "Canvas is too large");
    let doc = parse(&json).ok_or_else(|| anyhow::anyhow!("Unsupported canvas document"))?;
    if !attachments.is_empty() {
        let retained_bytes = || -> rusqlite::Result<i64> {
            tx.query_row(
                "SELECT COALESCE(SUM(byte_size), 0) FROM note_attachments WHERE note_id = ?1",
                [id],
                |r| r.get(0),
            )
        };
        let incoming = attachments.iter().map(|item| item.bytes.len() as i64).sum::<i64>();
        let mut retained = retained_bytes()?;
        if retained.saturating_add(incoming) > MAX_RETAINED {
            // Keep both documents: the save may checkpoint the previous one.
            let references = previous.attachment_ids().chain(doc.attachment_ids())
                .chain(keep_attachments.iter().map(String::as_str))
                .map(str::to_owned).collect();
            reclaim_note_attachments(&tx, id, references)?;
            retained = retained_bytes()?;
        }
        ensure!(retained.saturating_add(incoming) <= MAX_RETAINED, "Image limit exceeded");
        for item in attachments {
            ensure!(doc.attachment_ids().any(|id| id == item.id), "Unused canvas attachment");
            let size = item.bytes.len() as i64;
            tx.execute("INSERT INTO note_attachments (id, note_id, mime_type, width, height, byte_size, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![item.id, id, item.mime, item.width, item.height, size, item.bytes])?;
        }
    }
    doc.validate(&tx, id, &previous)?;
    let json = serde_json::to_string(&doc)?;
    let body = doc.body();
    let now = crate::db::now_ms();
    let checkpoint = tx.query_row("SELECT created_at FROM note_revisions WHERE note_id = ?1 ORDER BY created_at DESC LIMIT 1", [id], |r| r.get::<_, i64>(0)).optional()?;
    if json == old {
        tx.commit()?;
        return Ok(Saved { revision, body });
    }
    if checkpoint_before_save || checkpoint.is_none_or(|since| now - since >= 5_000) {
        crate::db::snapshot_revision(&tx, id)?;
    }
    tx.execute("UPDATE note_canvases SET revision = revision + 1, document_json = ?1, updated_at = ?2 WHERE note_id = ?3", params![json, now, id])?;
    tx.execute(
        "UPDATE notes SET body = ?1, updated_at = ?2 WHERE id = ?3",
        params![body, now, id],
    )?;
    tx.commit()?;
    Ok(Saved {
        revision: revision + 1,
        body,
    })
}

/// Run at startup, before any session undo history exists. Unknown documents
/// might reference attachments in ways this version does not understand.
pub fn reclaim_attachments(conn: &Connection) -> Result<()> {
    let tx = conn.unchecked_transaction()?;
    let ids = tx
        .prepare("SELECT DISTINCT note_id FROM note_attachments")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let Ok((version, _, current)) = stored(&tx, &id) else {
            continue;
        };
        if version != 1 {
            continue;
        }
        let Ok(doc) = serde_json::from_str::<Document>(&current) else {
            continue;
        };
        if doc.version == 1 {
            reclaim_note_attachments(&tx, &id, doc.attachment_ids().map(str::to_owned).collect())?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn reclaim_note_attachments(
    conn: &Connection,
    id: &str,
    mut references: HashSet<String>,
) -> Result<()> {
    let mut stmt = conn.prepare("SELECT canvas_document_json FROM note_revisions WHERE note_id = ?1 AND canvas_document_json IS NOT NULL")?;
    for json in stmt.query_map([id], |r| r.get::<_, String>(0))? {
        let Ok(doc) = serde_json::from_str::<Document>(&json?) else {
            return Ok(());
        };
        if doc.version != 1 {
            return Ok(());
        }
        references.extend(doc.attachment_ids().map(str::to_owned));
    }
    let attachment_ids = conn
        .prepare("SELECT id FROM note_attachments WHERE note_id = ?1")?
        .query_map([id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for item in attachment_ids {
        if !references.contains(&item) {
            conn.execute(
                "DELETE FROM note_attachments WHERE note_id = ?1 AND id = ?2",
                params![id, item],
            )?;
        }
    }
    Ok(())
}

pub fn restore(conn: &Connection, id: &str, json: &str) -> Result<String> {
    require_personal(conn, id, true)?;
    let (version, _, old) = stored(conn, id)?;
    ensure!(
        version == 1 && parse(&old).is_some(),
        "Unsupported canvas document"
    );
    let doc = parse(json).ok_or_else(|| anyhow::anyhow!("Unsupported canvas revision"))?;
    // A missing attachment is represented by a placeholder, not discarded.
    conn.execute("UPDATE note_canvases SET revision = revision + 1, document_json = ?1, updated_at = ?2 WHERE note_id = ?3",
        params![serde_json::to_string(&doc)?, crate::db::now_ms(), id])?;
    Ok(doc.body())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use serde_json::{Value, json};

    fn db() -> Connection {
        db::open(std::path::Path::new(":memory:")).unwrap()
    }
    fn uid() -> String {
        uuid::Uuid::new_v4().to_string()
    }
    fn save(
        conn: &Connection,
        id: &str,
        expected: i64,
        raw: Value,
        attachments: Vec<Attachment>,
    ) -> Result<Saved> {
        super::save(
            conn,
            id,
            expected,
            raw,
            prepare_attachments(attachments)?,
            false,
            &[],
        )
    }
    fn text(id: &str, x: i64, html: &str) -> Value {
        json!({"version":1, "boxes":[{"id":id,"type":"text","x":x,"y":12,"width":360,"widthMode":"auto","zIndex":0,"html":html}]})
    }

    #[test]
    fn canvas_projects_and_restores_geometry_without_replacing_legacy_notes() {
        let conn = db();
        let old = db::create_note(&conn, "en", "meeting", "").unwrap();
        let shared = db::create_writing_note(&conn, "en", "meeting", "team", None).unwrap();
        let note = db::create_writing_note(&conn, "en", "meeting", "", None).unwrap();
        let id = &note.id;
        assert!(
            !db::get_note(&conn, &old.id).unwrap().has_canvas
                && !shared.has_canvas
                && note.has_canvas
        );
        assert!(db::set_note_workspace(&conn, id, "team").is_err());
        assert!(
            db::update_note(
                &conn,
                id,
                &db::NotePatch {
                    body: Some("wrong".into()),
                    ..Default::default()
                }
            )
            .is_err()
        );
        let box_id = uid();
        let first = save(
            &conn,
            id,
            0,
            text(
                &box_id,
                48,
                "<p><strong>First box</strong></p><script>bad()</script>",
            ),
            vec![],
        )
        .unwrap();
        assert_eq!(first.body, "<p><strong>First box</strong></p>");
        assert!(save(&conn, id, 0, text(&box_id, 128, "<p>Stale</p>"), vec![]).is_err());
        assert_eq!(db::get_note(&conn, id).unwrap().body, first.body);
        conn.execute(
            "UPDATE note_revisions SET created_at = 0 WHERE note_id = ?1",
            [id],
        )
        .unwrap();
        let second = save(&conn, id, 1, text(&box_id, 128, &first.body), vec![]).unwrap();
        assert_eq!(second.revision, 2);
        let saved = db::list_note_revisions(&conn, id).unwrap();
        db::restore_note_revision(&conn, id, &saved[0].id).unwrap();
        let restored = read(&conn, id).unwrap();
        assert_eq!(restored.revision, 3);
        assert_eq!(restored.document.unwrap().boxes[0].x, 48);
        assert_eq!(db::get_note(&conn, id).unwrap().body, first.body);
        conn.execute(
            "UPDATE note_canvases SET version = 2 WHERE note_id = ?1",
            [id],
        )
        .unwrap();
        assert!(read(&conn, id).unwrap().document.is_none());
        assert!(save(&conn, id, 3, text(&box_id, 50, &first.body), vec![]).is_err());
    }

    #[test]
    fn quota_reclaims_expired_images_but_keeps_live_undo_and_revisions() {
        let conn = db();
        let note = db::create_writing_note(&conn, "en", "meeting", "", None).unwrap();
        let id = &note.id;
        let archived = uid();
        let undo = uid();
        let expired = uid();
        let latest = uid();
        let doc = |attachment_id: &str| {
            json!({"version":1,"boxes":[{
                "id":uid(),"type":"image","x":0,"y":0,"width":1,"height":1,
                "pixelWidth":1,"pixelHeight":1,"zIndex":0,"attachmentId":attachment_id
            }]})
        };
        for (attachment_id, bytes) in [(&archived, 1), (&undo, 1), (&expired, MAX_RETAINED - 2)] {
            conn.execute("INSERT INTO note_attachments VALUES (?1, ?2, 'image/png', 1, 1, ?3, X'00')",
                params![attachment_id, id, bytes]).unwrap();
        }
        save(&conn, id, 0, doc(&archived), vec![]).unwrap();
        db::snapshot_revision(&conn, id).unwrap();
        save(&conn, id, 1, serde_json::from_str(EMPTY).unwrap(), vec![]).unwrap();

        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(1, 1).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        let incoming = prepare_attachments(vec![Attachment {
            id: latest.clone(),
            mime: "image/png".into(),
            data: STANDARD.encode(bytes.get_ref()),
        }]).unwrap();
        super::save(&conn, id, 2, doc(&latest), incoming, false, std::slice::from_ref(&undo)).unwrap();
        assert!(attachment(&conn, id, &expired).is_err());
        for kept in [&latest, &archived, &undo] {
            assert!(attachment(&conn, id, kept).is_ok(), "lost {kept}");
        }
    }

    #[test]
    fn canvas_images_are_atomic_scoped_and_retained_in_trash() {
        let conn = db();
        let note = db::create_writing_note(&conn, "en", "meeting", "", None).unwrap();
        let other = db::create_writing_note(&conn, "en", "meeting", "", None).unwrap();
        let id = &note.id;
        let attachment_id = uid();
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(32, 16)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        let item = || Attachment {
            id: attachment_id.clone(),
            mime: "image/png".into(),
            data: STANDARD.encode(bytes.get_ref()),
        };
        let image_doc = |width, height| {
            json!({"version":1,"boxes":[{
                "id":uid(),"type":"image","x":48,"y":36,"width":width,"height":height,
                "pixelWidth":32,"pixelHeight":16,"zIndex":0,"attachmentId":attachment_id
            }]})
        };
        assert!(save(&conn, id, 0, image_doc(32, 31), vec![item()]).is_err());
        assert!(attachment(&conn, id, &attachment_id).is_err());
        let result = save(&conn, id, 0, image_doc(32, 16), vec![item()]).unwrap();
        assert!(result.body.is_empty());
        assert!(db::get_note(&conn, id).unwrap().has_canvas_content);
        assert!(attachment(&conn, &other.id, &attachment_id).is_err());
        assert!(save(&conn, &other.id, 0, image_doc(32, 16), vec![]).is_err());
        db::snapshot_revision(&conn, id).unwrap();
        let snapshot = db::list_note_revisions(&conn, id).unwrap().remove(0).id;
        save(&conn, id, 1, serde_json::from_str(EMPTY).unwrap(), vec![]).unwrap();
        assert!(!db::get_note(&conn, id).unwrap().has_canvas_content);
        reclaim_attachments(&conn).unwrap();
        db::restore_note_revision(&conn, id, &snapshot).unwrap();
        assert_eq!(read(&conn, id).unwrap().document.unwrap().boxes.len(), 1);
        db::delete_note(&conn, id).unwrap();
        reclaim_attachments(&conn).unwrap();
        assert_eq!(
            attachment(&conn, id, &attachment_id).unwrap().data,
            item().data
        );
        assert!(save(&conn, id, 3, image_doc(32, 16), vec![]).is_err());
        db::purge_note(&conn, id).unwrap();
        assert!(!exists(&conn, id).unwrap());
        let remaining: i64 = conn
            .query_row("SELECT count(*) FROM note_attachments", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }
}
