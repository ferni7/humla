# OneNote-style canvas for Humla

**Status:** Implemented. Native macOS acceptance is pending.

**Baseline:** Humla `0.89.0`, commit `ebb9ea0`.

## Goal and scope

Make the canvas the default writing surface for **new Personal notes on this Mac**. Click anywhere below the note header to type. Format text, move and resize independent boxes, and paste screenshots. Keep the recording bar, navigation, title, metadata and Summary, Transcript and Chat tabs unchanged.

| Note | Behaviour |
| --- | --- |
| New Personal note | Open an empty canvas immediately. No mode picker or **Use canvas** step. |
| Existing note without a canvas | Keep the current editor, even if the note is empty. |
| Shared workspace note | Keep the current editor until the workspace supports lossless canvas sync. |
| Read-only canvas | Render the document without editing controls. |

**Existing note migration is out of scope.** Do not backfill canvas rows, convert notes on open or first edit, or add conversion controls. Consider migration separately only if needed. Adding SQLite tables and columns for new notes does not change existing note content.

This release covers rich-text editing, not `.rtf` file import. Defer drawing, handwriting, shapes, connectors, zoom, threaded comments, collaboration, canvas sync, OneNote import, image annotation, cropping, OCR and AI image analysis. Do not add a whiteboard framework.

## 1. Writing surface

- Replace only the writing area below the metadata divider in `src/pages/Note.tsx`. Keep the header aligned as it is today.
- Move the canvas outside the `max-w-[640px]` / `max-w-[760px]` writing column. Use the full centre pane and at least its remaining viewport height.
- Move **Version history** into the existing `…` menu for canvas notes. A growing canvas has no document footer.
- Use a scrollable DOM surface with positioned elements, not an HTML `<canvas>`. Keep browser text selection, spell checking, input methods and accessibility.
- Keep the page background continuous. Show no grid, page boundaries, permanent box borders, shadows or card backgrounds.
- Show a subtle outline and handles on hover or selection. Keep keyboard focus visible. Use Humla’s theme tokens, shared menus and Lingui strings.
- Grow the scroll area vertically and horizontally as needed. Include padding beyond the furthest box. Auto-scroll near the viewport edges during a drag.
- Store non-negative coordinates relative to the scroll surface, not the window. Account for scroll offsets and pointer offsets within handles.
- Opening a panel or changing window width must not move boxes or rewrite saved widths. Keep all boxes reachable and restore scroll position per note during the session.
- Preserve `data-find-root="notes"`. Find must locate and scroll to text in inactive boxes.

## 2. Interaction contract

| Action | Result |
| --- | --- |
| Click blank space | Place a caret at the click. Create a temporary box, not a saved empty box. |
| Start typing or paste text | Commit the box on its first content change. Enter adds a paragraph in that box. |
| Click text in an inactive box | Activate it and place the caret at the clicked character in one click. |
| Drag through text | Select text, including across paragraphs. Never move the box. |
| Hover or select | Show the drag strip above the text and resize grip outside the right edge. |
| Drag the top handle | Move the box. Use pointer capture. Commit one change on release. |
| Drag the right text handle | Set the width. Height follows the content. |
| Drag an image corner | Resize proportionally. Keep the original image resolution. |
| Click elsewhere | Finish the current edit without a Save button. Discard an unused temporary box. |
| Escape | Cancel an unused box or active gesture. Otherwise leave text editing and select the box. Press again to deselect. |
| Delete or Backspace with a box selected | Delete that box. Inside the editor, delete text normally. |
| Cmd+C / Cmd+V | Copy and paste selected boxes. Preserve native selection and clipboard actions while editing text. |
| Cmd+Z / Cmd+Shift+Z | Undo or redo in the focused editor, or use canvas history when a box or the surface has focus. |
| Double-click an image | Open a full-resolution preview. Return focus to the box on close. |

Press Enter with the canvas focused to add a box. Support keyboard traversal in reading order, editing, movement, resizing and deletion. Never intercept input meant for Tiptap, an input method, a menu or another pane.

Start text boxes at 280 CSS pixels wide. Wrap at the box width and grow vertically. Consecutive paragraphs have no extra gap. Expand the surface when a box reaches the right edge. Preserve manually chosen widths. Allow overlap. Bring the active box forward temporarily and provide a way to select obscured boxes by keyboard. Keep persisted stacking order independent of reading order.

Treat creation, deletion, paste, movement and resizing as one undoable action each. Cancelled gestures restore their starting geometry. Keep session undo separate from saved version history. Switching boxes must not transfer undo history or formatting state between them.

## 3. Rich-text implementation

`src/components/Editor.tsx` already uses Tiptap 3 and saves HTML. Reuse its schema, controls, slash commands and Markdown table paste. Do not replace the editing engine.

- Mount one editable Tiptap instance for the active box. Render inactive boxes from the same validated schema with identical typography and spacing.
- Preserve selection and independent editor state or undo history by stable box ID. Do not rely on swapping HTML with `setContent` alone.
- Verify one-click caret placement and drag selection before building storage. Switching boxes must not cause layout shifts or interrupt composition.
- Keep formatting controls visible above the canvas. Apply them to the active text box without requiring a selection. Disable the controls when no text box is active.
- Keep headings, bold, italic, strikethrough, inline code, lists and tables. Include underline, highlighting and task checkboxes.
- Preserve rich-text paste and table paste. Defer font selection and arbitrary font sizes. Consider text colours after the core controls work.
- Keep the active editor and local draft stable when transcript, summary, title or other backend events arrive.

Keep `Note.tsx` responsible for composition and save coordination. Suggested implementation boundaries:

| Location | Responsibility |
| --- | --- |
| `src/components/canvas/` | `NoteCanvas`, box frames, text and image boxes, selection and controls. |
| `src/lib/canvas/` | Document types, geometry, clipboard routing, history and shared editor schema. Keep document operations pure where possible. |
| `src/hooks/` | Canvas document state, pointer and keyboard interactions, session history. |
| `src-tauri/src/canvas/` | Document validation, HTML projection and attachment handling. |
| `src-tauri/src/commands/canvas.rs` | Typed Tauri commands, access checks and save results. |
| `src-tauri/src/db.rs` | Schema, transactional note creation, saves, revision restore and purge. |

Humla is MIT. Use the CC0 [Openote data-model specification](https://github.com/icmric/openote/blob/4beb706e74ce6848380c35f951816e3770140a9b/docs/specs/11-data-model-spec.md) as a reference for stable IDs and coordinates. Implement behaviour independently. Do not copy or translate Openote’s AGPL canvas, clipboard or test code.

## 4. Document and storage contract

A row in `note_canvases` selects Canvas mode. Create the empty version-1 document in the same transaction as each new blank Personal note. Audit every creation path, including recording, calendar, meeting prompts, deep links and audio import. Opening an existing note must never create a canvas row. Do not infer mode from an empty `notes.body`.

Expose mode with note metadata so the view does not briefly mount the wrong editor. Enforce Personal scope and edit access in Rust. Block moves into shared workspaces until a lossless upload path exists.

| Storage | Fields |
| --- | --- |
| `note_canvases` | `note_id` primary key, `version`, `revision`, `document_json`, `updated_at` |
| `note_attachments` | `id`, `note_id`, `mime_type`, `width`, `height`, `byte_size`, `data` |
| `note_revisions` | Add nullable `canvas_document_json` to the existing snapshots. Include the document version. |

Example document:

```json
{
  "version": 1,
  "boxes": [
    { "id": "box-001", "type": "text", "x": 48, "y": 32, "width": 420, "widthMode": "auto", "zIndex": 1, "html": "<h2>Meeting notes</h2><p>Discussion</p>" },
    { "id": "box-002", "type": "text", "x": 520, "y": 32, "width": 280, "widthMode": "manual", "zIndex": 2, "html": "<h2>Action items</h2><ul><li>Follow up</li></ul>" },
    { "id": "box-003", "type": "image", "x": 48, "y": 310, "width": 640, "height": 360, "zIndex": 3, "attachmentId": "attachment-001" }
  ]
}
```

- Use stable, unique box IDs. Array order defines insertion, keyboard and reading order. Moving, resizing or stacking a box does not change that order.
- Store text width and sizing mode. Derive text height from content. Preserve image aspect ratio using validated attachment dimensions.
- Validate version, types, IDs, coordinates, dimensions, HTML and attachment ownership in Rust. Never mount arbitrary HTML. Reject non-finite or out-of-range geometry.
- Set and test explicit bounds for document bytes, box count, coordinates and widths during the prototype. Use the same limits in the client and backend.
- Open unknown versions or unsupported box types read-only. Show an explanation and safe preview where possible. Never overwrite content the client cannot preserve.
- Store only opaque attachment references in the document. Exclude filesystem paths, remote URLs, image bytes and Base64 data.
- Treat an image-only canvas as a non-empty note, even when `notes.body` is empty. Audit empty-note checks accordingly.

## 5. Saving, history and recovery

### Save coordination

Use `Note.tsx`’s `flushSave` boundary for all edits. The existing coordinator can send overlapping batches. Serialise canvas writes per note within that coordinator, not in a second independent autosave system.

1. Update the local draft immediately. Debounce typing using the existing 300 ms interval. Commit geometry only when a gesture finishes.
2. Send at most one canvas save per note at a time. Include the note ID, draft generation and expected canvas revision.
3. Retain newer changes while the request runs. Use the confirmed revision for the next save. Never replace newer local edits with an older response.
4. Make `flushSave` await pending and in-flight edits through the requested generation, including a queued follow-up save.
5. Keep failed drafts available for retry. Show a persistent error. On a stale revision, preserve both versions and require resolution before overwriting either.
6. Guard navigation and app quit until edits save or the user explicitly chooses how to handle a failure. Do not depend on unmount cleanup alone.

Keep the canvas revision independent of `notes.updated_at`. Recording and other field updates must not cause false conflicts. Never write to a purged note or apply a late response to another note.

### Atomic writes and history

- Treat the canvas document as authoritative. Check the expected revision, save the document, advance its revision and update `notes.body` in one transaction.
- Generate the ordered HTML projection in Rust. Reject independent body edits on canvas notes. Preserve the existing write path for ordinary notes.
- Include the full canvas in revision snapshots and deduplication. Geometry and image changes count even when text does not change.
- Keep the existing 30-revision limit initially. Group frequent layout edits into checkpoints so small moves do not consume the history. Never snapshot each pointer movement.
- Flush before restoring. Snapshot the current state, restore the document, rebuild the projection and advance the revision atomically. Invalidate stale editor state and session history.
- Never restore a text-only revision over a canvas. Keep boxes and attachments in Trash. Add both tables to `db::purge_note_rows` for permanent deletion.

## 6. Screenshot paste and attachments

- Handle PNG and JPEG clipboard items through the normal paste event. Verify macOS screenshot paste in the Tauri WebView before requesting broader permissions.
- Paste an independent image box at the latest insertion point or beside the active text box. Do not replace selected text. Preserve ordinary paste when no supported bitmap exists.
- Support image movement, proportional corner resizing, deletion, undo, clipboard copy and full-size preview. Support PNG and JPEG file drops from Finder through the same validation path.
- Validate encoded size, file signature, decoded dimensions and pixel count in Rust before allocating a full image buffer. Reject unreadable or oversized images without losing the draft.
- Keep the original resolution. Start with the following trial limits and validate them against real screenshots and large local libraries.

| Limit | Initial value |
| --- | --- |
| Encoded image size | 20 MB |
| Total retained attachments per note | 200 MB |
| Decoded pixels per image | 40 megapixels |
| Initial display width | 480–640 px when space permits. Do not enlarge small images. |

Save new bytes and their box reference atomically, or remove staged bytes after a failed save. Keep binary data out of note lists, recurring autosaves and HTML. Fetch images through a note-scoped read command. Use revocable object URLs without widening the Tauri asset protocol.

Show a placeholder for missing bytes and retain the reference. Keep attachments while the current document, an undo or redo action, or a saved revision can restore them. Reclaim unreferenced bytes after history expires. Test retention, quota recovery and permanent deletion.

## 7. Meeting and integration behaviour

- Keep `notes.body` as the HTML read surface for summaries, chat, search, automatic titles, exports, MCP and webhooks. Preserve paragraph, list, table and box boundaries during text extraction.
- Verify search and chat reindexing after saves and restores. Exercise the existing note-change notifications. Do not send geometry or image bytes to providers or integrations.
- Flush the correct note before Summary, Chat, Export, webhook and other actions that read the draft. Preserve existing provider and policy checks.
- Cover `RecordingBar.tsx`, `src/lib/shortcuts.ts`, menu-bar and notification actions, and backend summary triggers such as `src-tauri/src/auto_detect.rs`.
- **Never delay stopping audio capture because a canvas save failed.** Before automatic summary generation, request a flush for the recorded note and await confirmation with a bounded timeout.
- If the latest draft cannot be confirmed, report that limitation and offer retry. Never claim that a summary includes unconfirmed edits.
- Keep transcription, audio retention, meeting detection, speaker assignment and uploads unchanged. Existing text-only exports are not complete canvas backups. Defer image export and sync.

## 8. Build order and acceptance checks

| Phase | Completion check |
| --- | --- |
| 1. Interactive prototype | Add a `pnpm mock` scenario in `src/mockBoot.tsx` using the real Note layout. Verify full-width writing, one-click editing, selection, formatting, movement, resizing, undo and mock image paste before database work. |
| 2. Persistence | Add the schema, typed IPC, validation, serialised saves, atomic projection and history. Verify reopen, failed-save recovery, stale writes and unchanged ordinary notes. |
| 3. Images | Verify native screenshot paste, Finder drop, clipboard copy, resizing, preview, limits, retention, missing images, Trash and purge. |
| 4. Humla integration | Verify recording, all Stop paths, summaries, chat, search, titles, exports, webhooks and history restore. |
| 5. Default for new notes | Enable canvas creation for new Personal notes across creation paths. Verify existing notes and shared workspaces retain the current editor. No conversion step. |
| 6. Polish and Mac acceptance | Verify keyboard access, accessibility, themes, scroll restoration, performance and real meeting workflows on macOS. |

### Test matrix

- **TypeScript:** Scrolled coordinates, edge placement, overlap, pointer cancellation, auto-scroll, keyboard insertion, input composition, caret placement, text selection versus drag, per-box undo, paste routing and save races.
- **Rust:** Use temporary databases. Test creation scope, unchanged existing rows, round trips, stale saves, rollback, unsupported versions, HTML projection, indexing, revision pruning, attachment ownership, quotas and purge.
- **UI:** Check light and dark themes, narrow windows, sidebar and right-panel changes, long paragraphs, large tables, obscured boxes, inactive-text find, missing images and image-only notes.
- **Recovery:** Test a slow save followed by more edits, immediate note switching or quit, disk-full failure, paste followed by navigation, pending edits during restore and transcript updates during a drag.
- **Native shell:** Drop a JPEG on the header and confirm the note stays open. Open Settings over an active slash menu.
- **Test bundle:** Confirm the Integrations section does not offer MCP. Check that the bundle contains no MCP binary.
- **Mac acceptance:** Use a disposable local library and test chat endpoint. Paste a real screenshot with Cmd+V. Record, edit multiple boxes, stop, reopen and verify the latest text and transcript reach Summary and Chat. Test Stop with a failed save. Do not use real notes or a release build.
- **Automated checks:** Run `pnpm test`, `pnpm lint`, `pnpm build` and the relevant Rust tests. Record any checks that require a Mac.

Open `/mock.html?case=note-canvas` to exercise the real Note layout. Use `note-canvas-missing-image` and `note-canvas-save-failure` to check recovery. The mock harness does not modify a local library.

The release is complete when a new Personal note opens directly on the canvas without a mode switch. Reopening must preserve text, formatting, positions and images. Recording must remain reliable, and existing notes must remain unchanged.
