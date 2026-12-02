type TabState =
  | { kind: "text"; path: string; text: string; savedText: string }
  | { kind: "drawing" | "spreadsheet" | "image"; path: string };

export function getUnsavedPaths(
  tabs: readonly TabState[],
  dirtyDrawings: readonly string[],
): Set<string> {
  const paths = new Set(dirtyDrawings);
  for (const tab of tabs) {
    if (tab.kind === "text" && tab.text !== tab.savedText) paths.add(tab.path);
  }
  return paths;
}

export function listenForUnsavedChanges(
  target: EventTarget,
  hasChanges: () => boolean,
): () => void {
  const onBeforeUnload = (event: Event) => {
    if (hasChanges()) event.preventDefault();
  };
  target.addEventListener("beforeunload", onBeforeUnload);
  return () => target.removeEventListener("beforeunload", onBeforeUnload);
}
