export function isFileDrag(data: DataTransfer | null): boolean {
  // Browsers hide the FileList until drop. Check types and item kinds on entry.
  return !!data && (Array.from(data.types).includes("Files") ||
    Array.from(data.items).some((item) => item.kind === "file") || data.files.length > 0);
}

export function guardFileDrops(win: Window): () => void {
  const events = ["dragenter", "dragover", "drop"] as const;
  const guard = (event: DragEvent) => {
    // Cancel webview navigation, even outside a drop target. Let drop targets
    // receive the event and decide whether to import the file.
    if (isFileDrag(event.dataTransfer)) event.preventDefault();
  };
  for (const name of events) win.addEventListener(name, guard, true);
  return () => {
    for (const name of events) win.removeEventListener(name, guard, true);
  };
}
