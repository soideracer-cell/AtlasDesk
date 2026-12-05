import { useEffect, useEffectEvent, useRef } from 'react';

export function usePopupDismissal(open: boolean, onDismiss: () => void) {
  const anchor = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent(onDismiss);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) dismiss();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      anchor.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus();
      dismiss();
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return anchor;
}
