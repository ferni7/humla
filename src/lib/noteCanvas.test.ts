import { describe, expect, it, vi } from "vitest";
import { CanvasSaveQueue, imageDimensions, surfacePoint, transformBox, type CanvasDocument, type CanvasSave, type ImageBox, type TextBox } from "./noteCanvas";

const box: TextBox = { id: "text", type: "text", x: 20, y: 24, width: 360, widthMode: "auto", zIndex: 0, html: "<p>First</p>" };
const first: CanvasDocument = { version: 1, boxes: [box] };
const second: CanvasDocument = { version: 1, boxes: [{ ...box, html: "<p>Second</p>" }] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("note canvas geometry", () => {
  it("maps viewport points into the scrolled surface", () => {
    const surface = { scrollLeft: 80, scrollTop: 200, getBoundingClientRect: () => ({ left: 300, top: 160 }) } as HTMLElement;
    expect(surfacePoint(surface, 315, 200)).toEqual({ x: 95, y: 240 });
  });

  it("moves using the original pointer offset and clamps the origin", () => {
    expect(transformBox(box, { x: 12, y: -150 }, "move")).toMatchObject({ x: 32, y: 0 });
    expect(transformBox(box, { x: 35, y: 0 }, "resize")).toMatchObject({ width: 395, widthMode: "manual" });
  });

  it("resizes from original image dimensions, not a rounded display ratio", () => {
    const image: ImageBox = { id: "image", type: "image", x: 0, y: 0, width: 341, height: 192, pixelWidth: 1920, pixelHeight: 1080, attachmentId: "a", zIndex: 1 };
    expect(transformBox(image, { x: 619, y: 0 }, "resize")).toMatchObject({ width: 960, height: 540 });
  });
});

describe("canvas image limits", () => {
  it("reads the PNG header and rejects excessive decoded dimensions", async () => {
    const header = new Uint32Array(6);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x89504e47);
    view.setUint32(4, 0x0d0a1a0a);
    view.setUint32(8, 13);
    view.setUint32(12, 0x49484452);
    view.setUint32(16, 1920);
    view.setUint32(20, 1080);
    await expect(imageDimensions(new Blob([header], { type: "image/png" }))).resolves.toEqual({ width: 1920, height: 1080 });
    view.setUint32(16, 20_000);
    view.setUint32(20, 20_000);
    await expect(imageDimensions(new Blob([header], { type: "image/png" }))).rejects.toThrow();
  });
});

describe("canvas save queue", () => {
  it("serialises saves and flushes the newest draft against the confirmed revision", async () => {
    const gate = deferred<CanvasSave>();
    const save = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValueOnce({ revision: 6, body: "Second" });
    const confirmed = vi.fn();
    const queue = new CanvasSaveQueue(4, save, confirmed);
    queue.edit(first);
    const flushed = queue.flush();
    queue.edit(second, undefined, ["undo-image"]);
    expect(queue.flush()).toBe(flushed);
    expect(save.mock.calls).toEqual([[4, first, [], false, []]]);
    gate.resolve({ revision: 5, body: "First" });
    await flushed;
    expect(save.mock.calls).toEqual([[4, first, [], false, []], [5, second, [], false, ["undo-image"]]]);
    expect(confirmed).toHaveBeenLastCalledWith({ revision: 6, body: "Second" });
    expect(queue.dirty).toBe(false);
  });

  it("retains the draft and its image after a failed write", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce({ revision: 1, body: "" });
    const queue = new CanvasSaveQueue(0, save, vi.fn());
    const attachment = { id: "a", mime: "image/png", data: "AAAA" };
    const image: ImageBox = { id: "image", type: "image", x: 2, y: 2, width: 64, height: 64, pixelWidth: 64, pixelHeight: 64, attachmentId: "a", zIndex: 0 };
    const doc: CanvasDocument = { version: 1, boxes: [image] };
    queue.edit(doc, attachment);
    await expect(queue.flush()).rejects.toThrow("disk full");
    expect(queue.dirty).toBe(true);
    await queue.flush();
    expect(save.mock.calls).toEqual([[0, doc, [attachment], false, []], [0, doc, [attachment], false, []]]);
  });

  it("does not overwrite a conflict without explicit confirmation", async () => {
    const save = vi.fn().mockResolvedValueOnce({ conflict: 7 }).mockResolvedValueOnce({ revision: 8, body: "First" });
    const queue = new CanvasSaveQueue(6, save, vi.fn());
    queue.edit(first);
    await expect(queue.flush()).rejects.toMatchObject({ revision: 7 });
    expect(queue.dirty).toBe(true);
    queue.useRevision(7);
    await queue.flush();
    expect(save.mock.calls).toEqual([[6, first, [], false, []], [7, first, [], true, []]]);
  });
});
