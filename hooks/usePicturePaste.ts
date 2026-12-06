// 剪贴板图片粘贴监听 Hook：仅在启用、无输入框聚焦、可选无弹窗/本弹窗居顶且剪贴板含图片时触发导入（docs/picture.md）。
import { useEffect, useRef, type RefObject } from 'react';
import { extractClipboardImages, isEditableTarget } from '../utils/picture/paste';

export function usePicturePaste(opts: {
  enabled: boolean;
  ignoreWhenDialogOpen?: boolean;
  activeDialogRef?: RefObject<HTMLElement | null>;
  onPasteImages: (files: File[]) => void;
}): void {
  const ref = useRef(opts);
  ref.current = opts;

  useEffect(() => {
    if (!opts.enabled) return;
    const allowed = (target: EventTarget | null): boolean => {
      const cur = ref.current;
      if (!cur.enabled) return false;
      if (isEditableTarget(target) || isEditableTarget(document.activeElement)) return false;
      const dialogs = document.querySelectorAll('[role="dialog"], [data-review-session]');
      if (cur.ignoreWhenDialogOpen && dialogs.length > 0) return false;
      if (cur.activeDialogRef && dialogs.length > 0) {
        const top = dialogs[dialogs.length - 1];
        if (!cur.activeDialogRef.current?.contains(top)) return false;
      }
      return true;
    };
    // WebKit (Mac WKWebView) only enables ⌘V / Edit → Paste outside editable fields when `beforepaste` is cancelled;
    // without this the `paste` event never fires on the home page in the packaged app.
    const onBeforePaste = (e: Event) => { if (allowed(e.target)) e.preventDefault(); };
    const onPaste = (e: ClipboardEvent) => {
      if (!allowed(e.target)) return;
      const files = extractClipboardImages(e.clipboardData);
      if (files.length === 0) return;
      e.preventDefault();
      ref.current.onPasteImages(files);
    };
    window.addEventListener('beforepaste', onBeforePaste);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('beforepaste', onBeforePaste);
      window.removeEventListener('paste', onPaste);
    };
  }, [opts.enabled]);
}
