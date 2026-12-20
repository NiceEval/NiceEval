"use client";

import AsciinemaTerminal from "./site-asciinema-terminal";

// Hero「给 Agent」的终端录屏：通过 asciinema-player 回放 Claude Code 驱动真实
// niceeval 命令（接入、运行、查失败 locator、修复并重跑）的会话，由 scripts/record-home-casts.mjs 生成。
export default function AgentTerminalDemo({ ariaLabel, replayLabel }: { ariaLabel: string; replayLabel: string }) {
  return (
    <AsciinemaTerminal
      src="/casts/niceeval-agent.cast"
      label="claude"
      ariaLabel={ariaLabel}
      replayLabel={replayLabel}
    />
  );
}
