"use client";

import "asciinema-player/dist/bundle/asciinema-player.css";
import { useCallback, useEffect, useRef } from "react";
import { RotateCcw } from "lucide-react";
import type { Player } from "asciinema-player";

interface AsciinemaTerminalProps {
  src: string;
  label: string;
  ariaLabel: string;
  replayLabel: string;
  cols?: number;
  rows?: number;
}

export default function AsciinemaTerminal({
  src,
  label,
  ariaLabel,
  replayLabel,
  cols = 96,
  rows = 26,
}: AsciinemaTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<Player | null>(null);

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return undefined;
    let cancelled = false;
    let instance: Player | null = null;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    import("asciinema-player").then((AsciinemaPlayer) => {
      if (cancelled || !hostRef.current) return;
      hostRef.current.innerHTML = "";
      instance = AsciinemaPlayer.create(src, hostRef.current, {
        cols,
        rows,
        fit: "width",
        theme: "niceeval",
        preload: true,
        controls: "auto",
        autoPlay: !reducedMotion,
        loop: false,
        idleTimeLimit: 2,
        poster: reducedMotion ? "npt:999" : undefined,
        terminalLineHeight: 1.45,
        terminalFontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      });
      playerRef.current = instance;
    });

    return () => {
      cancelled = true;
      playerRef.current = null;
      if (instance) {
        instance.dispose();
        instance = null;
      }
      if (container) container.innerHTML = "";
    };
  }, [src, cols, rows]);

  const handleReplay = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    void player.seek(0).then(() => player.play());
  }, []);

  return (
    <div className="term" aria-label={ariaLabel}>
      <div className="term-window">
        <div className="terminal-head">
          <span>{label}</span>
          <button type="button" className="term-replay" aria-label={replayLabel} onClick={handleReplay}>
            <RotateCcw size={13} />
          </button>
        </div>
        <div className="term-cast-screen" translate="no">
          <div ref={hostRef} className="term-cast-host" />
        </div>
      </div>
    </div>
  );
}
