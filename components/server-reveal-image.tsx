'use client';

import { useEffect, useRef, useState } from 'react';
import type { Question } from '@/lib/supabase';
import { DEZOOM_STEP_MS, blockyConfig } from '@/lib/reveal';
import { fetchRevealFrame, type RevealFrame } from '@/lib/game-api';
import { cn } from '@/lib/utils';

/*
  Live games: the De-zoom or Blocky picture as the server draws it. Players never get the
  picture itself while the question runs. De-zoom asks for a new frame every second and
  zooms out to it smoothly; Blocky asks again each time more tiles open.
*/
export function ServerRevealImage({
  question, elapsedMs, sessionId, playerId, className,
}: { question: Question; elapsedMs: number; sessionId: string; playerId: string; className?: string }) {
  const [frame, setFrame] = useState<RevealFrame | null>(null);
  const [zoomedOut, setZoomedOut] = useState(false);
  const [failed, setFailed] = useState(false);
  const shown = useRef<string | null>(null);

  // De-zoom: one frame per step. Blocky: one per opening step.
  const step = question.type === 'dezoom' ? DEZOOM_STEP_MS : blockyConfig(question).step_ms;
  const tick = Math.floor(Math.max(0, elapsedMs) / step);

  useEffect(() => {
    let alive = true;
    fetchRevealFrame(sessionId, playerId).then((f) => {
      if (!alive) {
        if (f) URL.revokeObjectURL(f.url);
        return;
      }
      if (!f) return setFailed(true);
      setFailed(false);
      setZoomedOut(false);
      setFrame(f);
    });
    return () => {
      alive = false;
    };
  }, [sessionId, playerId, question.id, tick]);

  // Free the previous picture once a new one is on screen.
  useEffect(() => {
    if (!frame) return;
    const previous = shown.current;
    shown.current = frame.url;
    if (previous && previous !== frame.url) URL.revokeObjectURL(previous);
  }, [frame]);
  useEffect(() => () => {
    if (shown.current) URL.revokeObjectURL(shown.current);
  }, []);

  if (!frame) {
    return (
      <div className={cn('mx-auto w-full max-w-md aspect-video rounded-xl bg-card/60 border border-border flex items-center justify-center text-sm text-muted-foreground', className)}>
        {failed ? 'The picture could not be loaded.' : 'Loading the picture…'}
      </div>
    );
  }

  const dezoom = question.type === 'dezoom' && frame.stepMs > 0;
  return (
    <div className={cn('relative overflow-hidden rounded-xl bg-black/40 mx-auto w-fit', className)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        key={frame.url}
        src={frame.url}
        alt=""
        draggable={false}
        onLoad={() => requestAnimationFrame(() => setZoomedOut(true))}
        className="block max-h-[inherit] max-w-full select-none"
        style={
          dezoom
            ? {
                transform: `scale(${zoomedOut ? 1 : frame.scaleFrom})`,
                transformOrigin: `${frame.focusX * 100}% ${frame.focusY * 100}%`,
                transition: zoomedOut ? `transform ${frame.stepMs}ms linear` : 'none',
              }
            : undefined
        }
      />
    </div>
  );
}
