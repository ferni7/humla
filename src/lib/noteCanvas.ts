export type Point = { x: number; y: number };
export type BoxFrame = Point & { id: string; width: number; zIndex: number };
export type TextBox = BoxFrame & { type: "text"; html: string; widthMode: "auto" | "manual" };
export type ImageBox = BoxFrame & { type: "image"; height: number; pixelWidth: number; pixelHeight: number; attachmentId: string };
export type CanvasBox = TextBox | ImageBox;
export type CanvasDocument = { version: 1; boxes: CanvasBox[] };
export type CanvasRead = { revision: number; document: CanvasDocument | null };
export type CanvasAttachment = { id: string; mime: string; data: string };
export type CanvasSave = { revision: number; body: string };
export type CanvasWrite = CanvasSave | { conflict: number };

export class CanvasConflict extends Error {
  constructor(readonly revision: number) { super("canvas_conflict"); }
}

export const MAX_COORD = 32_768;
export const MAX_WIDTH = 4_096;
export const MAX_IMAGE_BYTES = 20_000_000;
export const MAX_IMAGE_PIXELS = 40_000_000;
export const MAX_BOXES = 512;
const bounded = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));

export function surfacePoint(surface: HTMLElement, clientX: number, clientY: number): Point {
  const rect = surface.getBoundingClientRect();
  return { x: clientX - rect.left + surface.scrollLeft, y: clientY - rect.top + surface.scrollTop };
}

export function position(point: Point): Point {
  return { x: bounded(point.x, 0, MAX_COORD), y: bounded(point.y, 0, MAX_COORD) };
}

export function transformBox(box: CanvasBox, delta: Point, operation: "move" | "resize"): CanvasBox {
  if (operation === "move") return { ...box, ...position({ x: box.x + delta.x, y: box.y + delta.y }) };
  if (box.type === "text") return { ...box, width: bounded(box.width + delta.x, 64, MAX_WIDTH), widthMode: "manual" };
  const max = Math.max(1, Math.min(MAX_WIDTH, Math.floor(MAX_COORD * box.pixelWidth / box.pixelHeight)));
  const width = bounded(box.width + delta.x, Math.min(64, max), max);
  return { ...box, width, height: Math.max(1, Math.round(box.pixelHeight * width / box.pixelWidth)) };
}

export function replaceBox(doc: CanvasDocument, box: CanvasBox): CanvasDocument {
  return { ...doc, boxes: doc.boxes.map((item) => item.id === box.id ? box : item) };
}

// Read encoded dimensions before the WebView can allocate a decoded bitmap.
// Rust validates the full image again before the transaction.
export async function imageDimensions(file: Blob): Promise<{ width: number; height: number }> {
  if (file.size > MAX_IMAGE_BYTES) throw new Error();
  const bytes = new DataView(await file.arrayBuffer());
  let width = 0;
  let height = 0;
  if (file.type === "image/png" && bytes.byteLength >= 24 && bytes.getUint32(0) === 0x89504e47 &&
      bytes.getUint32(4) === 0x0d0a1a0a && bytes.getUint32(12) === 0x49484452) {
    width = bytes.getUint32(16);
    height = bytes.getUint32(20);
  } else if (file.type === "image/jpeg" && bytes.byteLength >= 4 && bytes.getUint16(0) === 0xffd8) {
    const frames = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
    let offset = 2;
    while (offset + 3 < bytes.byteLength && bytes.getUint8(offset++) === 0xff) {
      while (offset < bytes.byteLength && bytes.getUint8(offset) === 0xff) offset++;
      if (offset + 2 >= bytes.byteLength) break;
      const marker = bytes.getUint8(offset++);
      if (marker === 0xda || marker === 0xd9) break;
      const length = bytes.getUint16(offset);
      if (length < 2 || offset + length > bytes.byteLength) break;
      if (frames.includes(marker) && length >= 7) {
        height = bytes.getUint16(offset + 3);
        width = bytes.getUint16(offset + 5);
        break;
      }
      offset += length;
    }
  }
  if (!width || !height || width > MAX_COORD || height > MAX_COORD || width * height > MAX_IMAGE_PIXELS) throw new Error();
  return { width, height };
}

export function attachmentIds(doc: CanvasDocument): Set<string> {
  return new Set(doc.boxes.flatMap((box) => box.type === "image" ? [box.attachmentId] : []));
}

/** Writes only one revision at a time. A failed write leaves the latest draft available. */
export class CanvasSaveQueue {
  private pending: { document: CanvasDocument; keepAttachments: string[] } | null = null;
  private flight: Promise<void> | null = null;
  private attachments = new Map<string, CanvasAttachment>();
  private checkpoint = false;

  constructor(
    private revision: number,
    private readonly save: (revision: number, doc: CanvasDocument, attachments: CanvasAttachment[], checkpoint: boolean, keepAttachments: string[]) => Promise<CanvasWrite>,
    private readonly confirmed: (result: CanvasSave) => void,
  ) {}

  get dirty() { return this.pending !== null || this.flight !== null; }
  get saving() { return this.flight !== null; }

  useRevision(revision: number) {
    if (this.flight) return;
    this.revision = revision;
    this.checkpoint = true;
  }

  pendingAttachment(id: string) { return this.attachments.get(id); }

  edit(document: CanvasDocument, attachment?: CanvasAttachment, keepAttachments: string[] = []) {
    if (attachment) this.attachments.set(attachment.id, attachment);
    this.pending = { document, keepAttachments };
  }

  flush(): Promise<void> {
    if (this.flight) return this.flight;
    if (!this.pending) return Promise.resolve();
    this.flight = this.drain().finally(() => { this.flight = null; });
    return this.flight;
  }

  private async drain() {
    while (this.pending) {
      const draft = this.pending;
      const attachments = [...attachmentIds(draft.document)].flatMap((id) => {
        const item = this.attachments.get(id);
        return item ? [item] : [];
      });
      const saved = await this.save(this.revision, draft.document, attachments, this.checkpoint, draft.keepAttachments);
      if ("conflict" in saved) throw new CanvasConflict(saved.conflict);
      this.checkpoint = false;
      this.revision = saved.revision;
      for (const attachment of attachments) this.attachments.delete(attachment.id);
      if (this.pending === draft) this.pending = null;
      this.confirmed(saved);
    }
  }
}
