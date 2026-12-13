// Count whole operations, not requests: transfers can require a second write and
// imports can remove an original after upload. Component unmount must not reset this.
const pending = new Set<symbol>();

export function beginWrite() {
  const id = Symbol();
  pending.add(id);
  return () => pending.delete(id);
}

export function desktopCloseStatus() {
  if (pending.size || document.querySelector('[data-desktop-busy="true"]')) return 'busy';
  if (document.querySelector('[data-desktop-editing="true"]')) return 'editing';
  return 'ready';
}

declare global {
  interface Window {
    atlasDeskCloseStatus?: typeof desktopCloseStatus;
  }
}

// The native host only reads this fixed status on the trusted page. No native
// objects or draft contents are exposed. A missing query is not permission to close.
export function installDesktopCloseStatus() {
  window.atlasDeskCloseStatus = desktopCloseStatus;
  return () => {
    delete window.atlasDeskCloseStatus;
  };
}
