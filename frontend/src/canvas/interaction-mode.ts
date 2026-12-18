export type CanvasMode = 'edit' | 'browse';

const preferenceKey = 'atlasdesk.canvas.interaction-mode';
const editableTarget =
  'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])';
export const canvasInteractiveTarget =
  editableTarget + ', button, a[href], label, summary, [role="button"]';

export function readCanvasMode(): CanvasMode {
  try {
    return localStorage.getItem(preferenceKey) === 'browse' ? 'browse' : 'edit';
  } catch {
    return 'edit';
  }
}

export function rememberCanvasMode(mode: CanvasMode): void {
  try {
    localStorage.setItem(preferenceKey, mode);
  } catch {
    // The current mode still works when browser preferences are unavailable.
  }
}

export function blocksCanvasShortcut(event: KeyboardEvent): boolean {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.keyCode === 229 ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    document.querySelector('dialog[open], [role="menu"], [aria-modal="true"], .workspace-popup')
  )
    return true;
  const space = event.code === 'Space' || event.key === ' ';
  return (
    event.target instanceof Element &&
    !!event.target.closest(space ? canvasInteractiveTarget : editableTarget)
  );
}
