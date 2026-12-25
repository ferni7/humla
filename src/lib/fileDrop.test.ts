import { describe, expect, it, vi } from "vitest";
import { guardFileDrops } from "./fileDrop";

function dragEvent(type: string, data: { types?: string[]; items?: { kind: string }[]; files?: File[] }) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: { types: [], items: [], files: [], ...data },
  });
  return event;
}

describe("file drop navigation guard", () => {
  it("blocks file navigation on the header and still delivers drops to targets", () => {
    const header = document.body.appendChild(document.createElement("header"));
    const drop = vi.fn((event: Event) => expect(event.defaultPrevented).toBe(true));
    header.addEventListener("drop", drop);
    const unbind = guardFileDrops(window);
    try {
      expect(header.dispatchEvent(dragEvent("dragenter", { types: ["Files"] }))).toBe(false);
      expect(header.dispatchEvent(dragEvent("dragover", { items: [{ kind: "file" }] }))).toBe(false);
      const files = [new File(["jpeg"], "photo.jpeg", { type: "image/jpeg" })];
      expect(header.dispatchEvent(dragEvent("drop", { files }))).toBe(false);
      expect(drop).toHaveBeenCalledOnce();
      expect(header.dispatchEvent(dragEvent("dragover", { types: ["text/plain"] }))).toBe(true);
    } finally {
      unbind();
      header.remove();
    }
    expect(document.body.dispatchEvent(dragEvent("dragover", { types: ["Files"] }))).toBe(true);
  });
});
