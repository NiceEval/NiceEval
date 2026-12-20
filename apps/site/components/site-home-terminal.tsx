"use client";

import AsciinemaTerminal from "./site-asciinema-terminal";

// Hero「给人类」的终端录屏：通过 asciinema-player 回放真实 PTY 录制的
// `niceeval exp compare` 与 `niceeval show` 会话，由 scripts/record-home-casts.mjs 生成。
export default function TerminalDemo({ ariaLabel, replayLabel }: { ariaLabel: string; replayLabel: string }) {
  return (
    <AsciinemaTerminal
      src="/casts/niceeval-cli.cast"
      label="niceeval"
      ariaLabel={ariaLabel}
      replayLabel={replayLabel}
    />
  );
}
