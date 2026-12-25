import { afterEach, expect, it, vi } from "vitest";
import { editCanvasSession, flushCanvasSession, makeCanvasSession, pendingCanvasSessions, trackCanvasImport } from "./canvasSessions";
import { ipc } from "./ipc";
import type { CanvasDocument } from "./noteCanvas";

afterEach(() => {
  pendingCanvasSessions.clear();
  vi.restoreAllMocks();
});

it("holds navigation and quit flushes until an image import has been saved", async () => {
  const save = vi.spyOn(ipc, "saveCanvas").mockResolvedValue({ revision: 1, body: "" });
  const session = makeCanvasSession("note", { version: 1, boxes: [] }, 0);
  const attachment = { id: "photo", mime: "image/jpeg", data: "AAAA" };
  const document: CanvasDocument = { version: 1, boxes: [{ id: "box", type: "image", attachmentId: attachment.id,
    x: 1, y: 2, zIndex: 0, width: 12, height: 8, pixelWidth: 12, pixelHeight: 8 }] };
  let finishDecode!: () => void;
  const decode = new Promise<void>((resolve) => { finishDecode = resolve; });
  const importing = trackCanvasImport("note", session, async () => {
    await decode;
    editCanvasSession("note", session, document, attachment, [attachment.id]);
  });

  expect(pendingCanvasSessions.get("note")).toBe(session);
  const finished = vi.fn();
  const flush = flushCanvasSession("note").then(finished);
  await Promise.resolve();
  expect(save).not.toHaveBeenCalled();
  expect(finished).not.toHaveBeenCalled();
  finishDecode();
  await Promise.all([importing, flush]);
  expect(save).toHaveBeenCalledWith("note", 0, document, [attachment], false, [attachment.id]);
  expect(finished).toHaveBeenCalledOnce();
  expect(pendingCanvasSessions.has("note")).toBe(false);
});
