import { afterEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NoteCanvas } from "./NoteCanvas";

const initial = { version: 1 as const, boxes: [] };
const onImport = (run: () => Promise<void>) => void run();

function jpegDrop() {
  const header = Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0, 7, 8, 0, 64, 0, 96);
  return {
    types: ["Files"],
    items: [],
    files: [new File([header], "photo.jpg", { type: "image/jpeg" })],
  };
}

afterEach(() => vi.unstubAllGlobals());

it("imports a dropped JPEG as one image box at the drop point", async () => {
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() })));
  const onChange = vi.fn();
  render(<NoteCanvas noteId="note" initial={initial} readOnly={false} onChange={onChange} onImport={onImport} />);
  const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: 120, clientY: 180 });
  Object.defineProperty(event, "dataTransfer", { value: jpegDrop() });
  expect(fireEvent(screen.getByText("Click anywhere to type…"), event)).toBe(false);
  await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith(
    { version: 1, boxes: [expect.objectContaining({ type: "image", x: 120, y: 156, pixelWidth: 96, pixelHeight: 64 })] },
    expect.objectContaining({ id: expect.any(String), mime: "image/jpeg" }),
    [expect.any(String)],
  ));
});

it("prevents file navigation without importing into a read-only canvas", () => {
  const onChange = vi.fn();
  render(<NoteCanvas noteId="note" initial={initial} readOnly onChange={onChange} onImport={onImport} />);
  expect(fireEvent.drop(screen.getByText("Click anywhere to type…"), { dataTransfer: jpegDrop() })).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
});
