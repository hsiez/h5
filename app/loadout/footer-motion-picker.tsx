'use client';

import { useEffect, useState } from 'react';
import styles from './footer-motion-picker.module.css';

const modes = ['Original', 'Spring', 'Bloom', 'Glass'];

export default function FooterMotionPicker({ initial, replay }: {
  initial: string;
  replay: () => void;
}) {
  const [mode, setMode] = useState(modes.find(m => m.toLowerCase() === initial) ?? 'Glass');
  function select(value: string) {
    setMode(value);
    const url = new URL(location.href);
    url.searchParams.set('motion', value.toLowerCase());
    window.history.replaceState(null, '', url);
    replay();
  }
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.repeat || event.defaultPrevented ||
          document.querySelector('[data-item-layer]') || !(event.target instanceof HTMLElement) ||
          event.target.closest('input,textarea,select,[contenteditable]')) return;
      const value = modes[Number(event.key) - 1];
      if (value) select(value);
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  return <div className={styles.picker} data-motion={mode} role="group" aria-label="Footer transition">
    {modes.map((value, index) => <button key={value} type="button" aria-pressed={value === mode}
      aria-keyshortcuts={String(index + 1)} onClick={() => select(value)}>
      <small aria-hidden="true">{index + 1}</small>{value}
    </button>)}
    <button type="button" aria-label="Replay transition" title="Replay transition" onClick={() => select(mode)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 11a9 9 0 1 1 2 7M3 4v7h7"/>
      </svg>
    </button>
  </div>;
}
