import { emit, listen } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useRecordingStore } from "./store";
import { ipc } from "./ipc";
import { CanvasConflict, CanvasSaveQueue, type CanvasAttachment, type CanvasDocument } from "./noteCanvas";

export type CanvasSession = {
  document: CanvasDocument;
  queue: CanvasSaveQueue;
  imports: Set<Promise<void>>;
  body: string | undefined;
  conflict?: number;
};

// Only unsaved drafts survive the Note view. A failed background save must
// not discard changes just because the note was switched before IPC resolved.
export const pendingCanvasSessions = new Map<string, CanvasSession>();

export function makeCanvasSession(id: string, document: CanvasDocument, revision: number): CanvasSession {
  const session: CanvasSession = { document, imports: new Set(), queue: new CanvasSaveQueue(revision,
    (expected, doc, attachments, checkpoint, keep) => ipc.saveCanvas(id, expected, doc, attachments, checkpoint, keep),
    ({ body }) => { session.body = body; }), body: undefined };
  return session;
}

export function editCanvasSession(id: string, session: CanvasSession, document: CanvasDocument, attachment: CanvasAttachment | undefined, keepAttachments: string[]) {
  session.document = document;
  session.queue.edit(document, attachment, keepAttachments);
  pendingCanvasSessions.set(id, session);
}

function releaseIfClean(id: string, session: CanvasSession) {
  if (!session.imports.size && !session.queue.dirty && pendingCanvasSessions.get(id) === session) {
    pendingCanvasSessions.delete(id);
  }
}

export function trackCanvasImport(id: string, session: CanvasSession, run: () => Promise<void>) {
  // Register before decoding starts so leaving the note cannot unmount it.
  const flight = Promise.resolve().then(run).finally(() => {
    session.imports.delete(flight);
    releaseIfClean(id, session);
  });
  session.imports.add(flight);
  pendingCanvasSessions.set(id, session);
  return flight;
}

export async function flushCanvasSession(id: string, session = pendingCanvasSessions.get(id)) {
  if (!session) return;
  try {
    while (session.imports.size || session.queue.dirty) {
      if (session.imports.size) await Promise.all(session.imports);
      if (session.queue.dirty) await session.queue.flush();
    }
    session.conflict = undefined;
    const store = useRecordingStore.getState();
    for (const error of store.errors) if (error.kind === "canvas" && error.noteId === id) store.dismissError(error.id);
  } catch (error) {
    if (error instanceof CanvasConflict) session.conflict = error.revision;
    if (window.location.pathname !== `/note/${id}`) {
      useRecordingStore.getState().pushError({ noteId: id, kind: "canvas", sticky: true,
        message: i18n._(msg`Open the note to retry the save.`) });
    }
    throw error;
  }
  releaseIfClean(id, session);
}

export function bindCanvasFlush() {
  if (!isTauri()) return;
  void listen<{ id: string; token: string }>("canvas-flush-request", ({ payload }) => {
    void flushCanvasSession(payload.id).then(
      () => emit(`canvas-flush-${payload.token}`, true),
      () => emit(`canvas-flush-${payload.token}`, false),
    ).catch(console.error);
  }).catch(console.error);
  void listen<{ token: string }>("canvas-flush-all-request", ({ payload }) => {
    void Promise.all([...pendingCanvasSessions.keys()].map((id) => flushCanvasSession(id))).then(
      () => emit(`canvas-flush-${payload.token}`, true),
      () => emit(`canvas-flush-${payload.token}`, false),
    ).catch(console.error);
  }).catch(console.error);
  window.addEventListener("beforeunload", (event) => {
    if (!pendingCanvasSessions.size) return;
    event.preventDefault();
  });
}
