import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent } from "react";
import { useLingui } from "@lingui/react/macro";
import { GripHorizontal, ImageOff, MoveDiagonal } from "lucide-react";
import type { Editor } from "@tiptap/react";
import { CanvasFormattingBar, CanvasTextEditor, type MountedCanvasEditor } from "../Editor";
import { ipc } from "../../lib/ipc";
import { pendingCanvasSessions } from "../../lib/canvasSessions";
import { isFileDrag } from "../../lib/fileDrop";
import {
  MAX_BOXES, imageDimensions, position, replaceBox, surfacePoint, transformBox,
  type CanvasAttachment, type CanvasBox, type CanvasDocument, type ImageBox, type Point, type TextBox,
} from "../../lib/noteCanvas";

const EMPTY = "<p></p>";
const CHROME_GUTTER = 24;
const START_BOX_WIDTH = 280;
const HANDLE = "absolute z-10 touch-none";
const HIDDEN_HANDLE = "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100";

function insertionPoint(surface: HTMLElement, clientX: number, clientY: number): Point {
  const at = surfacePoint(surface, clientX, clientY);
  return { x: at.x, y: at.y - CHROME_GUTTER };
}
const scrollPositions = new Map<string, Point>();

type Gesture = { pointer: number; start: Point; box: CanvasBox; operation: "move" | "resize" };
type Change = { box: CanvasBox; previous?: CanvasBox; kind: "add" | "remove" | "geometry"; index: number };

function bytesToUrl(item: CanvasAttachment) {
  const bytes = Uint8Array.from(atob(item.data), (byte) => byte.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: item.mime }));
}

function CanvasImage({ box, noteId, local }: { box: ImageBox; noteId: string; local?: Blob }) {
  const { t } = useLingui();
  const [src, setSrc] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let disposed = false;
    let url: string | undefined;
    if (local) {
      url = URL.createObjectURL(local);
      setSrc(url);
    } else {
      const staged = pendingCanvasSessions.get(noteId)?.queue.pendingAttachment(box.attachmentId);
      void (staged ? Promise.resolve(staged) : ipc.canvasAttachment(noteId, box.attachmentId)).then((item) => {
        if (disposed) return;
        url = bytesToUrl(item);
        setSrc(url);
      }).catch(() => { if (!disposed) setSrc(undefined); });
    }
    return () => { disposed = true; if (url) URL.revokeObjectURL(url); };
  }, [noteId, box.attachmentId, local]);
  return src ? <>
    <img alt={t`Pasted image`} src={src} draggable={false} className="block w-full h-full object-contain [image-orientation:none]"
      onError={() => setSrc(undefined)} onDoubleClick={() => dialog.current?.showModal()} />
    <dialog ref={dialog} aria-label={t`Image preview`} className="m-auto max-w-[95vw] max-h-[95vh] p-3 rounded bg-[var(--color-surface)] text-[var(--color-text)] backdrop:bg-black/60"
      onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      <form method="dialog" className="text-right mb-2"><button className="nd-btn">{t`Close`}</button></form>
      {/* Mount the full-size image only once the box has loaded its local bytes. */}
      <img src={src} alt={t`Pasted image`} className="max-h-[85vh] object-contain [image-orientation:none]" />
    </dialog>
  </> : <div className="flex h-full items-center justify-center gap-2 border border-[var(--color-line)] text-sm text-[var(--color-text-muted)]"><ImageOff size={16} />{t`Image unavailable`}</div>;
}

export function NoteCanvas({ noteId, initial, readOnly, onChange, onImport }: {
  noteId: string;
  initial: CanvasDocument;
  readOnly: boolean;
  onChange: (document: CanvasDocument, attachment: CanvasAttachment | undefined, keepAttachments: string[]) => void;
  onImport: (run: () => Promise<void>) => void;
}) {
  const { t } = useLingui();
  const [doc, setDoc] = useState(initial);
  const latest = useRef(initial);
  const surface = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string>();
  const [mountedEditor, setMountedEditor] = useState<MountedCanvasEditor | null>(null);
  const [active, setActive] = useState<{ id: string; focus: Point | "start" }>();
  const [temporary, setTemporary] = useState<TextBox>();
  const [preview, setPreview] = useState<CanvasBox>();
  const [error, setError] = useState(false);
  const gesture = useRef<Gesture | undefined>(undefined);
  const blankPress = useRef<Point | null>(null);
  const scrollFrame = useRef(0);
  const point = useRef<Point>({ x: 48, y: 36 });
  const undo = useRef<Change[]>([]);
  const redo = useRef<Change[]>([]);
  const images = useRef(new Map<string, Blob>());
  const copied = useRef<CanvasBox | undefined>(undefined);
  const editors = useRef(new Map<string, Editor>());

  useEffect(() => {
    const cache = editors.current;
    return () => {
      cancelAnimationFrame(scrollFrame.current);
      for (const editor of cache.values()) editor.destroy();
      cache.clear();
    };
  }, []);

  useEffect(() => {
    const el = surface.current;
    const saved = scrollPositions.get(noteId);
    if (el && saved) el.scrollTo(saved.x, saved.y);
  }, [noteId]);

  function commit(next: CanvasDocument, attachment?: CanvasAttachment) {
    latest.current = next;
    setDoc(next);
    // These boxes can reappear without a database revision.
    const retained = new Set<string>();
    for (const box of [copied.current, ...[...undo.current, ...redo.current].map((item) => item.box)]) {
      if (box?.type === "image") retained.add(box.attachmentId);
    }
    onChange(next, attachment, [...retained]);
  }
  function record(change: Change) {
    undo.current = [...undo.current.slice(-29), change];
    redo.current = [];
  }
  function focusBox(id: string) {
    requestAnimationFrame(() => surface.current?.querySelector<HTMLElement>(`[data-box="${CSS.escape(id)}"]`)?.focus());
  }
  function append(box: CanvasBox, attachment?: CanvasAttachment) {
    if (latest.current.boxes.length >= MAX_BOXES) { setError(true); return; }
    record({ box, kind: "add", index: latest.current.boxes.length });
    commit({ ...latest.current, boxes: [...latest.current.boxes, box] }, attachment);
  }
  function frame(at: Point) {
    return { ...position(at), id: crypto.randomUUID(), width: START_BOX_WIDTH, zIndex: latest.current.boxes.length };
  }
  function insert(at: Point) {
    if (readOnly) return;
    if (latest.current.boxes.length >= MAX_BOXES) { setError(true); return; }
    setError(false);
    point.current = position(at);
    const box: TextBox = { ...frame(at), type: "text", widthMode: "auto", html: EMPTY };
    setTemporary(box);
    setActive({ id: box.id, focus: "start" });
    setSelected(box.id);
  }
  function edit(box: TextBox, html: string) {
    if (readOnly) return;
    const existing = latest.current.boxes.find((item) => item.id === box.id);
    if (existing?.type === "text") commit(replaceBox(latest.current, { ...existing, html }));
    else if (html !== EMPTY) {
      append({ ...box, html });
      setTemporary(undefined);
    }
  }
  function select(id?: string) {
    setTemporary(undefined);
    setActive(undefined);
    setSelected(id);
    if (id) focusBox(id);
  }
  function remove(id: string) {
    const index = latest.current.boxes.findIndex((item) => item.id === id);
    if (index < 0) return;
    record({ box: latest.current.boxes[index], kind: "remove", index });
    commit({ ...latest.current, boxes: latest.current.boxes.filter((box) => box.id !== id) });
    select();
    surface.current?.focus();
  }
  function history(back: boolean) {
    const from = back ? undo : redo;
    const to = back ? redo : undo;
    const change = from.current.pop();
    if (!change) return;
    to.current.push(change);
    const current = latest.current.boxes.find((box) => box.id === change.box.id);
    const boxes = latest.current.boxes.slice();
    if (change.kind === "geometry") {
      const target = back ? change.previous : change.box;
      if (target && current) {
        const next = current.type === "text" && target.type === "text" ? { ...target, html: current.html } : target;
        commit(replaceBox(latest.current, next));
        select(next.id);
      }
      return;
    }
    if ((change.kind === "add") === back) {
      if (current) change.box = current;
      commit({ ...latest.current, boxes: boxes.filter((box) => box.id !== change.box.id) });
      select();
      surface.current?.focus();
    } else {
      if (boxes.length >= MAX_BOXES) { setError(true); return; }
      boxes.splice(change.index, 0, change.box);
      commit({ ...latest.current, boxes });
      select(change.box.id);
    }
  }
  function geometry(box: CanvasBox, next: CanvasBox) {
    if (box.x === next.x && box.y === next.y && box.width === next.width) return;
    record({ box: next, previous: box, kind: "geometry", index: 0 });
    commit(replaceBox(latest.current, next));
  }
  function begin(event: PointerEvent, box: CanvasBox, operation: Gesture["operation"]) {
    if (event.button !== 0 || !surface.current || readOnly) return;
    event.preventDefault();
    select(box.id);
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { box, operation, pointer: event.pointerId, start: surfacePoint(surface.current, event.clientX, event.clientY) };
  }
  function drag(event: PointerEvent, finish: boolean) {
    const el = surface.current;
    const g = gesture.current;
    if (!el || !g || g.pointer !== event.pointerId) return;
    const { clientX, clientY } = event;
    const atPointer = () => {
      const at = surfacePoint(el, clientX, clientY);
      return transformBox(g.box, { x: at.x - g.start.x, y: at.y - g.start.y }, g.operation);
    };
    cancelAnimationFrame(scrollFrame.current);
    if (finish) { cancel(); geometry(g.box, atPointer()); return; }
    const previewAtPointer = () => {
      if (gesture.current !== g) return;
      const rect = el.getBoundingClientRect();
      const step = (value: number, start: number, end: number) => value < start + 24 ? -8 : value > end - 24 ? 8 : 0;
      const x = step(clientX, rect.left, rect.right);
      const y = step(clientY, rect.top, rect.bottom);
      el.scrollBy(x, y);
      setPreview(atPointer());
      if (x || y) scrollFrame.current = requestAnimationFrame(previewAtPointer);
    };
    previewAtPointer();
  }
  function cancel() { cancelAnimationFrame(scrollFrame.current); gesture.current = undefined; setPreview(undefined); }

  async function decodeImage(file: File, at: Point) {
    try {
      if (latest.current.boxes.length >= MAX_BOXES) throw new Error();
      const { width, height } = await imageDimensions(file);
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const attachmentId = crypto.randomUUID();
      const display = Math.min(width, 560, surface.current ? Math.max(64, surface.current.clientWidth - 64) : 560);
      const box: ImageBox = { ...frame(at), type: "image", attachmentId, width: display, height: Math.max(1, Math.round(height * display / width)), pixelWidth: width, pixelHeight: height };
      if (!surface.current) return;
      images.current.set(attachmentId, file);
      append(box, { id: attachmentId, mime: file.type, data });
      select(box.id);
      setError(false);
    } catch { setError(true); }
  }
  function paste(event: ClipboardEvent) {
    if (readOnly) return;
    const supported = (type: string) => type === "image/png" || type === "image/jpeg";
    const file = [...event.clipboardData.files].find((item) => supported(item.type)) ??
      [...event.clipboardData.items].find((item) => item.kind === "file" && supported(item.type))?.getAsFile();
    if (file) {
      event.preventDefault();
      const box = latest.current.boxes.find((item) => item.id === active?.id);
      const at = box ? { x: box.x + box.width + 16, y: box.y } : point.current;
      onImport(() => decodeImage(file, at));
    } else if (!active && copied.current && event.clipboardData.getData("application/x-humla-box") === copied.current.id) {
      event.preventDefault();
      const box = { ...copied.current, ...frame(point.current), width: copied.current.width };
      append(box);
      select(box.id);
    }
  }
  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (readOnly || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      if (event.defaultPrevented) return;
      if (gesture.current) cancel();
      else if (active) {
        select(temporary ? undefined : active.id);
        if (temporary) surface.current?.focus();
      } else { select(); surface.current?.focus(); }
      event.stopPropagation();
      return;
    }
    if (active || event.defaultPrevented) return;
    if (event.key === "Enter" && event.target === event.currentTarget && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      const el = event.currentTarget;
      insert({ x: el.scrollLeft + 48, y: el.scrollTop + 36 + Math.min(10, doc.boxes.length) * 24 });
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
      event.preventDefault(); event.stopPropagation(); history(!event.shiftKey); return;
    }
    const box = latest.current.boxes.find((item) => item.id === selected);
    if (!box) return;
    if (event.key === "Backspace" || event.key === "Delete") { event.preventDefault(); remove(box.id); }
    const frame = event.currentTarget.querySelector(`[data-box="${CSS.escape(box.id)}"]`);
    if (event.key === "Enter" && event.target === frame) {
      event.preventDefault();
      if (box.type === "text") setActive({ id: box.id, focus: "start" });
      else frame?.querySelector<HTMLDialogElement>("dialog")?.showModal();
    }
    const delta = { ArrowLeft: { x: -8, y: 0 }, ArrowRight: { x: 8, y: 0 }, ArrowUp: { x: 0, y: -8 }, ArrowDown: { x: 0, y: 8 } }[event.key];
    if (delta && !event.metaKey && !event.ctrlKey) {
      event.preventDefault(); geometry(box, transformBox(box, delta, event.shiftKey ? "resize" : "move"));
    }
  }
  const boxes = temporary ? [...doc.boxes, temporary] : doc.boxes;
  const shown = boxes.map((box) => preview?.id === box.id ? preview : box);
  const width = Math.max(0, ...shown.map((box) => box.x + box.width + 48));
  const height = CHROME_GUTTER + Math.max(0, ...shown.map((box) => box.y + (box.type === "image" ? box.height : 120) + 48));
  // Box stacking stays local to the canvas, below app dialogs and backdrops.
  return <section className="note-canvas isolate relative flex min-h-0 flex-1 flex-col">
    {!readOnly && <CanvasFormattingBar editor={mountedEditor && mountedEditor.id === active?.id ? mountedEditor.editor : null} />}
    <span aria-hidden="true" className={`canvas-focus-mark pointer-events-none absolute right-4 ${readOnly ? "top-2" : "top-11"} z-[1030] rounded border border-[var(--color-line)] bg-[var(--color-surface)] px-2 py-0.5 text-xs text-[var(--color-text-muted)]`}>
      {readOnly ? t`Note canvas` : <><kbd>↵</kbd>{" "}{t`Add text box`}</>}
    </span>
    {error && <div className="px-4 py-1.5 text-xs text-[var(--color-text-muted)]" role="alert">{t`Cannot add this box or image. Check the canvas and image limits.`}</div>}
    <div ref={surface} tabIndex={0} aria-label={t`Note canvas`} aria-keyshortcuts={readOnly ? undefined : "Enter"} data-find-root="notes"
      className="canvas-surface flex-1 min-h-0 overflow-auto outline-none"
      onScroll={(event) => {
        if (scrollPositions.size >= 200 && !scrollPositions.has(noteId)) {
          const oldest = scrollPositions.keys().next().value;
          if (oldest) scrollPositions.delete(oldest);
        }
        scrollPositions.set(noteId, { x: event.currentTarget.scrollLeft, y: event.currentTarget.scrollTop });
      }} onPointerMove={(event) => drag(event, false)} onPointerUp={(event) => drag(event, true)}
      onPointerCancel={cancel} onLostPointerCapture={cancel} onKeyDown={keyboard} onPasteCapture={paste}
      onCopy={(event) => {
        if (active) return;
        const box = latest.current.boxes.find((item) => item.id === selected);
        if (!box) return;
        if (box.type === "text" && window.getSelection()?.toString()) return;
        event.preventDefault();
        copied.current = box;
        event.clipboardData.setData("application/x-humla-box", box.id);
        if (box.type === "text") event.clipboardData.setData("text/html", box.html);
        else if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
          const png = (async () => {
            const item = images.current.get(box.attachmentId) ?? await ipc.canvasAttachment(noteId, box.attachmentId).then((data) => new Blob([Uint8Array.from(atob(data.data), (b) => b.charCodeAt(0))], { type: data.mime }));
            if (!item) throw new Error();
            if (item.type === "image/png") return item;
            const bitmap = await createImageBitmap(item);
            const canvas = document.createElement("canvas");
            canvas.width = bitmap.width; canvas.height = bitmap.height;
            canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
            bitmap.close();
            return new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error())));
          })();
          void navigator.clipboard.write([new ClipboardItem({ "image/png": png })]).catch(() => setError(true));
        }
      }}
      onDragOver={(event) => {
        if (isFileDrag(event.dataTransfer)) event.dataTransfer.dropEffect = readOnly ? "none" : "copy";
      }}
      onDropCapture={(event) => {
        if (!isFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        if (readOnly) return;
        const file = event.dataTransfer.files[0] ?? Array.from(event.dataTransfer.items)
          .find((item) => item.kind === "file")?.getAsFile();
        if (file) {
          const at = insertionPoint(event.currentTarget, event.clientX, event.clientY);
          onImport(() => decodeImage(file, at));
        }
      }}>
      <div className="relative min-h-full min-w-full" style={{ width, minHeight: `max(100%, ${height}px)` }}
        onPointerDownCapture={(event) => {
          blankPress.current = event.isPrimary && event.button === 0 && event.target === event.currentTarget
            ? { x: event.clientX, y: event.clientY } : null;
        }}
        onPointerCancelCapture={() => { blankPress.current = null; }}
        onClick={(event) => {
          // A drag from text to blank space can dispatch a click on their common parent.
          const start = blankPress.current;
          blankPress.current = null;
          if (!start || event.target !== event.currentTarget || !surface.current) return;
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
          insert(insertionPoint(surface.current, event.clientX, event.clientY));
        }}>
        {!boxes.length && <span className="pointer-events-none absolute left-12 top-9 text-sm text-[var(--color-text-muted)]">{t`Click anywhere to type…`}</span>}
        {shown.map((box) => {
          const editing = active?.id === box.id && !readOnly;
          const chosen = selected === box.id;
          const handles = chosen ? "" : HIDDEN_HANDLE;
          return <div key={box.id} data-box={box.id} tabIndex={editing ? -1 : 0}
            aria-label={box.type === "text" ? t`Text box` : t`Image box`}
            className={`group absolute rounded-b-lg ${!readOnly ? "hover:outline hover:outline-1 hover:outline-[var(--color-line)]" : ""} ${chosen && !readOnly ? "outline outline-1 outline-[var(--color-line)]" : ""} focus-visible:outline focus-visible:outline-[var(--color-interactive)]`}
            style={{ left: box.x, top: box.y + CHROME_GUTTER, width: box.width, height: box.type === "image" ? box.height : undefined, zIndex: chosen ? 1024 : box.zIndex }}
            onFocus={(event) => {
              if (event.target === event.currentTarget && !readOnly) {
                setSelected(box.id);
                if (active?.id !== box.id) { setActive(undefined); setTemporary(undefined); }
              }
            }}
            onClick={(event) => {
              if (readOnly || editing || (event.target as Element).closest("button,dialog")) return;
              if (window.getSelection()?.toString()) return;
              setSelected(box.id); setTemporary(undefined);
              if (box.type === "text") setActive({ id: box.id, focus: { x: event.clientX, y: event.clientY } });
              else select(box.id);
            }}>
            {!readOnly && <>
              <button type="button" aria-label={t`Move box`} className={`${HANDLE} ${handles} inset-x-0 bottom-full flex h-5 cursor-move items-center justify-center rounded-t-lg bg-[var(--color-pill-hover)] text-[var(--color-text-muted)] outline outline-1 outline-[var(--color-line)] focus-visible:outline-[var(--color-interactive)]`}
                onPointerDown={(event) => begin(event, box, "move")}><GripHorizontal size={15} /></button>
              <button type="button" aria-label={t`Resize box`} className={`${HANDLE} ${handles} left-full ${box.type === "image" ? "top-full cursor-nwse-resize" : "top-1/2 h-8 w-2.5 -translate-y-1/2 cursor-ew-resize rounded-r-full bg-[var(--color-interactive)]"}`}
                onPointerDown={(event) => begin(event, box, "resize")}>{box.type === "image" && <MoveDiagonal size={14} />}</button>
            </>}
            {box.type === "image" ? <CanvasImage box={box} noteId={noteId} local={images.current.get(box.attachmentId)} /> :
              <div className="canvas-text-box min-h-12 px-3 py-2">
                {editing ? <CanvasTextEditor id={box.id} cache={editors} initialHTML={box.html}
                  onChange={(html) => edit(box, html)} focusAt={active.focus} onEditorChange={setMountedEditor} /> :
                  <div className="prose-note" dangerouslySetInnerHTML={{ __html: box.html.replace(/<input(?=[\s>])/g, "<input disabled") }} />}
              </div>}
          </div>;
        })}
      </div>
    </div>
  </section>;
}
