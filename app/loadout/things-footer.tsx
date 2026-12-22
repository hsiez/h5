'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { lazy, Suspense, useEffect, useImperativeHandle, useRef, useState, type CSSProperties } from 'react';
import type { CatalogItem } from '@/lib/catalog/types';
import { itemHref } from './catalog-navigation';
import geometry from './footer-geometry.module.css';
import slugs from './footer-slugs.json';
import styles from './loadout.module.css';

const FooterMotionPicker = lazy(() => import('./footer-motion-picker'));

function Drawing({ item, preview, replay }: { item: CatalogItem; preview: boolean; replay?: React.Ref<() => void> }) {
  const { slug, regionId, title } = item;
  const [photo, setPhoto] = useState('');
  const [active, setActive] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  function cancelPending() {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }

  useEffect(() => cancelPending, []);

  function leave() {
    cancelPending();
    setActive(false);
  }

  function enter(demo = false) {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (connection?.saveData || (!demo && !matchMedia('(hover: hover) and (pointer: fine)').matches)) return;
    window.clearTimeout(timer.current);
    // An abandoned hover must never reveal a late response.
    const id = window.setTimeout(async () => {
      const size = matchMedia('(max-width: 700px)').matches ? 'mobile' : 'desktop';
      const src = `/things/hover/${size}-${slug}.webp`;
      if (photo !== src) {
        const image = new Image();
        image.fetchPriority = 'low';
        image.src = src;
        try { await image.decode(); } catch { return; }
      }
      if (timer.current !== id) return;
      setPhoto(src);
      setActive(true);
      if (demo) timer.current = window.setTimeout(leave, 1300);
    }, demo ? 145 : 55);
    timer.current = id;
  }

  useImperativeHandle(replay, () => () => {
    leave();
    enter(true);
  });

  return <Link href={itemHref(slug, regionId, preview)} prefetch={false} scroll={false}
    className={`${styles.drawing} ${geometry[slug]}`} aria-label={title} draggable={false}
    onPointerEnter={event => { if (event.pointerType === 'mouse') enter(); }}
    onPointerLeave={leave} onPointerCancel={leave} onPointerDown={cancelPending}
    onFocus={event => { if (event.currentTarget.matches(':focus-visible')) enter(); }} onBlur={leave}
    data-active={active || undefined}
    style={photo ? { '--cutout': `url("${photo}")` } as CSSProperties : undefined}>
    <span aria-hidden="true"><span /></span>
  </Link>;
}

export function ThingsFooter({ items, preview }: {
  items: Record<string, CatalogItem>;
  preview: boolean;
}) {
  const motion = useSearchParams().get('motion');
  const replay = useRef<() => void>(null);
  const target = items.ddddd ? 'ddddd' : 'belt';
  return <>
    {motion && <Suspense fallback={null}>
      <FooterMotionPicker initial={motion} replay={() => replay.current?.()} />
    </Suspense>}
    <footer className={styles.footerArtwork}>
      <picture>
        <source media="(max-width: 700px)" srcSet="/things/footer-mobile.webp" />
        <img src="/things/footer-desktop.webp" alt="" width="1920" height="270" decoding="async" draggable={false} />
      </picture>
      <div className={styles.collage}>
        {slugs.map(slug => items[slug] && <Drawing key={slug} item={items[slug]} preview={preview} replay={motion && slug === target ? replay : undefined} />)}
      </div>
    </footer>
  </>;
}
