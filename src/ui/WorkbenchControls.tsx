import * as React from 'react';

const paths = {
  search: <><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.2 3.2"/></>,
  branch: <><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5c0 4-8 2-8 6"/></>,
  warning: <path d="M8 1.8 14.5 14h-13L8 1.8ZM8 6v3.5M8 11.6v.1"/>,
  trash: <><path d="M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5"/></>,
  chevron: <path d="m6 4 4 4-4 4"/>,
  session: <path d="M3 3.5h10v7H8l-3 2v-2H3z"/>,
  refresh: <path d="M13.5 6A5.7 5.7 0 1 0 13 11M13.5 2.5V6H10"/>,
  storage: <><ellipse cx="8" cy="4" rx="5.5" ry="2.25"/><path d="M2.5 4v8c0 3 11 3 11 0V4M2.5 8c0 3 11 3 11 0"/></>,
  clean: <path d="m8 1 5.5 2v4c0 3.5-2.4 6-5.5 7.6C4.9 13 2.5 10.5 2.5 7V3zM5.6 7.5l1.7 1.7 3.3-3.4"/>,
  layers: <path d="m8 1 6.5 3.5L8 8 1.5 4.5zM1.5 8 8 11.5 14.5 8M1.5 11.5 8 15l6.5-3.5"/>,
  expand: <path d="m4 6 4-4 4 4M4 10l4 4 4-4"/>,
  collapse: <path d="m4 2 4 4 4-4M4 14l4-4 4 4"/>,
  sidebar: <><rect x="2" y="2.75" width="12" height="10.5" rx="1.8"/><path d="M6 2.75v10.5"/></>,
  chart: <><path d="M2.5 13.5h11"/><path d="M4.5 11V8M8 11V4.5M11.5 11V6.5"/></>,
};

export function WorkbenchIcon({ name }: { name: keyof typeof paths }) {
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

export function WorkbenchModal({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(close);
  React.useLayoutEffect(() => { closeRef.current = close; }, [close]);
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const modal = ref.current;
    modal?.querySelector<HTMLElement>('button, input, textarea')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== 'Tab' || !modal) return;
      const focusable = Array.from(modal.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]'));
      if (!focusable.length) { event.preventDefault(); modal.focus(); return; }
      const first = focusable[0]!, last = focusable[focusable.length - 1]!;
      if (!modal.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); previous?.focus(); };
  }, []);
  return <div className="oct-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div ref={ref} className="oct-modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      {children}
    </div>
  </div>;
}
