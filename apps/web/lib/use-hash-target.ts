'use client';

import { useEffect } from 'react';

/**
 * Lists load after the page, so the browser cannot scroll to `#id` on its
 * own. Once `ready`, move to the element named by the hash and focus it
 * (the element needs `tabIndex={-1}`), so search results land on the record.
 */
export function useHashTarget(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    function focusTarget(): void {
      const hash = window.location.hash.slice(1);
      if (hash === '') return;
      let id: string;
      try {
        id = decodeURIComponent(hash);
      } catch {
        return;
      }
      const target = document.getElementById(id);
      if (target === null) return;
      target.scrollIntoView({ block: 'start' });
      target.focus({ preventScroll: true });
    }
    focusTarget();
    window.addEventListener('hashchange', focusTarget);
    return () => {
      window.removeEventListener('hashchange', focusTarget);
    };
  }, [ready]);
}
