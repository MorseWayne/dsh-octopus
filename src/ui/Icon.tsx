import * as React from 'react';

const ICON_PATHS = {
  chevron: 'm6 9 6 6 6-6', check: 'm5 12 4 4L19 6', reset: 'M4 11a8 8 0 1 1 2 6m-2-6V5m0 6h6',
  info: 'M12 11v5m0-8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
};

export function Icon({ name }: { name: keyof typeof ICON_PATHS }) {
  return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={ICON_PATHS[name]} /></svg>;
}
