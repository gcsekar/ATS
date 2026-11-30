import { useEffect } from 'react';

// Close a dialog on Esc. Listens in the capture phase and cancels the key so it doesn't also
// leave browser full screen; where supported (Chromium, in full screen) the Keyboard Lock API
// keeps Esc for the page while the dialog is open.
export default function useCloseOnEscape(onClose, enabled = true) {
  useEffect(() => {
    if (!enabled) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    navigator.keyboard?.lock?.(['Escape']).catch(() => {});
    return () => {
      document.removeEventListener('keydown', onKey, true);
      navigator.keyboard?.unlock?.();
    };
  }, [onClose, enabled]);
}
