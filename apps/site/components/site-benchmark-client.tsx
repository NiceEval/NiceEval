"use client";

import dynamic from "next/dynamic";
import { ArrowDown, ArrowUp, ChevronRight, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatCost,
  formatDuration,
  formatPct,
  formatTokens,
  pickLocalized,
  type BenchmarkCell,
  type BenchmarkFamily,
  type BenchmarkRun,
  type BenchmarkSnapshot,
} from "../lib/benchmarks";
import type { BenchmarkDictionary, Locale } from "../lib/content";
import { initAnalytics, track } from "../src/analytics";
import { Header } from "./site-header";

const BenchmarkDrawer = dynamic(() => import("./site-benchmark-drawer"), { ssr: false });

type SortKey = "score" | "cost" | "tokens" | "duration";
type TaskFilter = "all" | "issues" | "perfect";

function getRunMeanTokens(run: BenchmarkRun): number | null {
  const count = run.cells.filter((c) => c.inputTokens !== null || c.outputTokens !== null).length;
  if (count === 0) return null;
  return (run.tokens.input + run.tokens.output) / count;
}

function getRunMeanCost(run: BenchmarkRun): number | null {
  const count = run.cells.filter((c) => c.costUSD !== null).length;
  if (count === 0 || run.costUSD === null) return null;
  return run.costUSD / count;
}

function getRunMeanDuration(run: BenchmarkRun): number | null {
  const count = run.cells.filter((c) => c.durationMs !== null).length;
  if (count === 0) return null;
  return run.totalDurationMs / count;
}

export default function BenchmarkClient({
  snapshot,
  locale,
  t,
}: {
  snapshot: BenchmarkSnapshot;
  locale: Locale;
  t: BenchmarkDictionary;
}) {
  const bp = t.benchmarkPage;

  useEffect(() => {
    initAnalytics();
    if (process.env.NODE_ENV === "development") {
      import("react-grab");
    }
  }, []);

  const [family, setFamily] = useState<BenchmarkFamily>("harness");
  const [showRawScore, setShowRawScore] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>("score");
  const [sortAsc, setSortAsc] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [domainFilter, setDomainFilter] = useState<string>("all");
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [search, setSearch] = useState("");
  const [hoveredEvalId, setHoveredEvalId] = useState<string | null>(null);
  const [activeCell, setActiveCell] = useState<BenchmarkCell | null>(null);

  const familyRuns = useMemo(() => {
    const list = snapshot.runs.filter((r) => r.family === family);
    return [...list].sort((a, b) => {
      const dir = sortAsc ? 1 : -1;
      if (sortKey === "score") {
        const av = showRawScore ? (a.score.rawRatio ?? -1) : (a.score.ratio ?? -1);
        const bv = showRawScore ? (b.score.rawRatio ?? -1) : (b.score.ratio ?? -1);
        return (av - bv) * dir;
      }
      if (sortKey === "cost") {
        return ((getRunMeanCost(a) ?? 999) - (getRunMeanCost(b) ?? 999)) * dir;
      }
      if (sortKey === "tokens") {
        return ((getRunMeanTokens(a) ?? 999_999_999) - (getRunMeanTokens(b) ?? 999_999_999)) * dir;
      }
      return ((getRunMeanDuration(a) ?? 999_999_999) - (getRunMeanDuration(b) ?? 999_999_999)) * dir;
    });
  }, [snapshot.runs, family, sortKey, sortAsc, showRawScore]);

  const activeRun: BenchmarkRun | null = useMemo(() => {
    if (familyRuns.length === 0) return null;
    return familyRuns.find((r) => r.runId === selectedRunId) ?? familyRuns[0];
  }, [familyRuns, selectedRunId]);

  const handleFamilyChange = (next: BenchmarkFamily) => {
    setFamily(next);
    setSelectedRunId(null);
    setDomainFilter("all");
    setTaskFilter("all");
    setSearch("");
    track("Switch Benchmark Suite", { family: next, locale });
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortAsc((prev) => !prev);
    } else {
      setSortKey(key);
      setSortAsc(key !== "score");
    }
  };

  const filteredCells = useMemo(() => {
    if (!activeRun) return [];
    const q = search.trim().toLowerCase();
    return activeRun.cells.filter((cell) => {
      if (domainFilter !== "all" && cell.domain !== domainFilter) return false;
      if (taskFilter === "issues") {
        const isIssue =
          cell.verdict === "errored" ||
          cell.zeroedByGate ||
          cell.assertionSummary.gateFailed > 0 ||
          (cell.scoreEarned !== null && cell.scoreMax !== null && cell.scoreEarned < cell.scoreMax);
        if (!isIssue) return false;
      } else if (taskFilter === "perfect") {
        const isPerfect =
          !cell.zeroedByGate &&
          cell.verdict !== "errored" &&
          cell.scoreEarned !== null &&
          cell.scoreMax !== null &&
          cell.scoreMax > 0 &&
          cell.scoreEarned >= cell.scoreMax;
        if (!isPerfect) return false;
      }
      if (q) {
        const meta = snapshot.evalCatalog[cell.evalId];
        const hay =
          `${cell.evalId} ${cell.domain} ${meta ? `${meta.title.en} ${meta.title.zh} ${meta.description.en} ${meta.description.zh}` : ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeRun, domainFilter, taskFilter, search, snapshot.evalCatalog]);

  // Cost vs score scatter points for active run
  const scatterPoints = useMemo(() => {
    if (!activeRun) return { points: [], maxCost: 1 };
    const valid = activeRun.cells.filter((c) => c.costUSD !== null && c.scoreMax !== null && c.scoreMax > 0);
    const maxCost = Math.max(0.5, ...valid.map((c) => c.costUSD ?? 0)) * 1.1;
    const points = valid.map((c) => {
      const effectiveVal = showRawScore ? (c.rawScoreEarned ?? c.scoreEarned ?? 0) : (c.scoreEarned ?? 0);
      const pct = c.scoreMax ? Math.max(0, Math.min(1, effectiveVal / c.scoreMax)) : 0;
      const tone =
        c.verdict === "errored" || c.zeroedByGate ? "bad" : pct >= 0.999 ? "good" : pct >= 0.7 ? "accent" : "warn";
      return {
        cell: c,
        cost: c.costUSD ?? 0,
        pct,
        tone,
      };
    });
    return { points, maxCost };
  }, [activeRun, showRawScore]);

  const hoveredPoint = useMemo(
    () => scatterPoints.points.find((p) => p.cell.evalId === hoveredEvalId) ?? null,
    [scatterPoints.points, hoveredEvalId],
  );

  const primaryCandidate = activeRun?.candidateVersion ?? snapshot.runs[0]?.candidateVersion ?? "—";
  const exportedDate = snapshot.exportedAt.slice(0, 10);
  const harnessCount = snapshot.runs.find((r) => r.family === "harness")?.cells.length ?? 23;
  const installCount = snapshot.runs.find((r) => r.family === "install")?.cells.length ?? 4;

  const openInspector = (cell: BenchmarkCell) => {
    setActiveCell(cell);
    track("Inspect Benchmark Attempt", { evalId: cell.evalId, locator: cell.locator ?? "", locale });
  };

  return (
    <>
      <Header locale={locale} t={t} route={{ name: "benchmark" }} />
      <main className="bench-page shell">
        <section className="bench-hero">
          <div className="bench-meta-strip">
            <span className="bench-meta-pill">
              {bp.candidateLabel}: <code>niceeval@{primaryCandidate}</code>
            </span>
            <span className="bench-meta-pill">
              {bp.updatedLabel}: <code>{exportedDate}</code>
            </span>
            <span className="bench-meta-pill">
              SDK: <code>{snapshot.source.protocol}</code>
            </span>
          </div>
          <h1>{bp.title}</h1>
          <p className="bench-intent">{bp.intent}</p>
        </section>

        <section className="bench-toolbar" aria-label="Benchmark controls">
          <div className="bench-suite-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={family === "harness"}
              className={`bench-suite-tab ${family === "harness" ? "active" : ""}`}
              onClick={() => handleFamilyChange("harness")}
            >
              <div className="bench-suite-tab-head">
                <span>{bp.suiteHarness}</span>
                <code>{harnessCount}</code>
              </div>
              <small>{bp.suiteHarnessDesc}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={family === "install"}
              className={`bench-suite-tab ${family === "install" ? "active" : ""}`}
              onClick={() => handleFamilyChange("install")}
            >
              <div className="bench-suite-tab-head">
                <span>{bp.suiteInstall}</span>
                <code>{installCount}</code>
              </div>
              <small>{bp.suiteInstallDesc}</small>
            </button>
          </div>

          <div className="bench-mode-toggle" role="group" aria-label={bp.scoreModeLabel}>
            <span className="bench-mode-label">{bp.scoreModeLabel}</span>
            <div className="bench-segmented">
              <button
                type="button"
                aria-pressed={!showRawScore}
                className={!showRawScore ? "active" : ""}
                onClick={() => setShowRawScore(false)}
              >
                {bp.scoreModeGated}
              </button>
              <button
                type="button"
                aria-pressed={showRawScore}
                className={showRawScore ? "active" : ""}
                onClick={() => setShowRawScore(true)}
              >
                {bp.scoreModeRaw}
              </button>
            </div>
          </div>
        </section>

        {/* Leaderboard Table (inspired by nextjs.org/evals) */}
        <section className="bench-leaderboard-wrap" aria-label="Leaderboard">
          <div className="bench-table-scroll">
            <table className="bench-leaderboard">
              <thead>
                <tr>
                  <th>{bp.colAgent}</th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("score")}>
                      <span>{bp.colScore}</span>
                      {sortKey === "score" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                  <th>{bp.colCoverage}</th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("tokens")}>
                      <span>{bp.colTokens}</span>
                      {sortKey === "tokens" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("cost")}>
                      <span>{bp.colCost}</span>
                      {sortKey === "cost" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("duration")}>
                      <span>{bp.colDuration}</span>
                      {sortKey === "duration" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                {familyRuns.map((run) => {
                  const selected = activeRun?.runId === run.runId;
                  const ratio = run.score.ratio;
                  const rawRatio = run.score.rawRatio;
                  const meanTokens = getRunMeanTokens(run);
                  const meanCost = getRunMeanCost(run);
                  const meanDuration = getRunMeanDuration(run);
                  const totalTokens = run.tokens.input + run.tokens.output;

                  return (
                    <tr
                      key={run.runId}
                      className={selected ? "is-selected" : ""}
                      onClick={() => setSelectedRunId(run.runId)}
                    >
                      <td>
                        <div className="bench-agent-cell">
                          <strong>{pickLocalized(run.label, locale)}</strong>
                          <div className="bench-agent-sub">
                            <code>{run.experimentId}</code>
                            {run.reasoningEffort && <span>· {run.reasoningEffort}</span>}
                            {run.candidateVersion && <span>· v{run.candidateVersion}</span>}
                          </div>
                        </div>
                      </td>
                      <td className="is-num">
                        <div className="bench-score-cell">
                          <div className="bench-score-top">
                            <strong className={ratio !== null && ratio >= 0.8 ? "is-good" : "is-warn"}>
                              {formatPct(ratio)}
                            </strong>
                            <code>
                              {run.score.earned}/{run.score.possible}
                            </code>
                            {showRawScore && run.score.rawEarned !== run.score.earned && (
                              <span className="bench-raw-pill">
                                raw {formatPct(rawRatio)} ({run.score.rawEarned})
                              </span>
                            )}
                          </div>
                          <div className="bench-bar-track" aria-hidden="true">
                            {showRawScore && rawRatio !== null && (
                              <div className="bench-bar-raw" style={{ width: `${Math.min(100, rawRatio * 100)}%` }} />
                            )}
                            <div
                              className={`bench-bar-fill ${ratio !== null && ratio >= 0.8 ? "is-good" : "is-warn"}`}
                              style={{ width: `${Math.min(100, (ratio ?? 0) * 100)}%` }}
                            />
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="bench-cov-cell">
                          <span>
                            {run.coverage.observed}/{run.coverage.expected} observed
                          </span>
                          <div className="bench-cov-badges">
                            {run.score.zeroedByGateCount > 0 && (
                              <span className="bench-badge bad">
                                {run.score.zeroedByGateCount} {bp.gateZeroed}
                              </span>
                            )}
                            {run.verdicts.errored > 0 && (
                              <span className="bench-badge bad">{run.verdicts.errored} errored</span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="is-num">
                        <div className="bench-metric-stack">
                          <code>{formatTokens(meanTokens)}</code>
                          <span>
                            {formatTokens(totalTokens)} {bp.totalSuffix}
                          </span>
                        </div>
                      </td>
                      <td className="is-num">
                        <div className="bench-metric-stack">
                          <code>{formatCost(meanCost)}</code>
                          <span>
                            {formatCost(run.costUSD)} {bp.totalSuffix}
                          </span>
                        </div>
                      </td>
                      <td className="is-num">
                        <div className="bench-metric-stack">
                          <code>{formatDuration(meanDuration)}</code>
                          <span>
                            {formatDuration(run.totalDurationMs)} {bp.totalSuffix}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* Breakdown + Cost vs Score SVG Scatter */}
        {activeRun && (
          <section className="bench-viz-grid">
            <div className="bench-panel">
              <div className="bench-panel-head">
                <h2>{family === "harness" ? bp.domainsTitle : bp.installHostsTitle}</h2>
                {family === "harness" && domainFilter !== "all" && (
                  <button type="button" className="bench-link-btn" onClick={() => setDomainFilter("all")}>
                    {bp.domainsAll}
                  </button>
                )}
              </div>

              {family === "harness" ? (
                <div className="bench-domain-grid">
                  {activeRun.domainScores.map((d) => {
                    const effective = showRawScore ? d.rawEarned : d.earned;
                    const ratio = d.possible > 0 ? effective / d.possible : 0;
                    const active = domainFilter === d.domain;
                    return (
                      <button
                        type="button"
                        key={d.domain}
                        className={`bench-domain-card ${active ? "active" : ""}`}
                        onClick={() => setDomainFilter(active ? "all" : d.domain)}
                      >
                        <div className="bench-domain-head">
                          <span className="bench-domain-name">{d.domain}</span>
                          <code>{d.evalCount} evals</code>
                        </div>
                        <div className="bench-domain-score">
                          <strong className={ratio >= 0.85 ? "is-good" : "is-warn"}>{formatPct(ratio)}</strong>
                          <code>
                            {effective}/{d.possible}
                          </code>
                        </div>
                        <div className="bench-bar-track" aria-hidden="true">
                          <div
                            className={`bench-bar-fill ${ratio >= 0.85 ? "is-good" : "is-warn"}`}
                            style={{ width: `${Math.min(100, ratio * 100)}%` }}
                          />
                        </div>
                        <div className="bench-domain-foot">
                          <span>{formatCost(d.costUSD)}</span>
                          {d.zeroedByGate > 0 && <span className="is-bad">{d.zeroedByGate} gate-0</span>}
                          {d.errored > 0 && <span className="is-bad">{d.errored} errored</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="bench-domain-grid">
                  {activeRun.cells.map((cell) => {
                    const meta = snapshot.evalCatalog[cell.evalId];
                    const effective = showRawScore
                      ? (cell.rawScoreEarned ?? cell.scoreEarned ?? 0)
                      : (cell.scoreEarned ?? 0);
                    const ratio = cell.scoreMax ? effective / cell.scoreMax : 0;
                    return (
                      <button
                        type="button"
                        key={cell.evalId}
                        className="bench-domain-card"
                        onClick={() => openInspector(cell)}
                      >
                        <div className="bench-domain-head">
                          <span className="bench-domain-name">
                            {meta ? pickLocalized(meta.title, locale) : cell.evalId}
                          </span>
                          {cell.zeroedByGate ? (
                            <span className="bench-badge bad">GATE 0</span>
                          ) : (
                            <span className="bench-badge good">PASS</span>
                          )}
                        </div>
                        <div className="bench-domain-score">
                          <strong className={cell.zeroedByGate && !showRawScore ? "is-bad" : "is-good"}>
                            {formatPct(ratio)}
                          </strong>
                          <code>
                            {effective}/{cell.scoreMax ?? 0}
                          </code>
                        </div>
                        <div className="bench-bar-track" aria-hidden="true">
                          <div
                            className={`bench-bar-fill ${cell.zeroedByGate && !showRawScore ? "is-bad" : "is-good"}`}
                            style={{ width: `${Math.min(100, ratio * 100)}%` }}
                          />
                        </div>
                        <div className="bench-domain-foot">
                          <span>{formatCost(cell.costUSD)}</span>
                          <span>{formatDuration(cell.durationMs)}</span>
                          {cell.rawScoreEarned !== null && cell.zeroedByGate && !showRawScore && (
                            <span>raw {cell.rawScoreEarned}</span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="bench-panel bench-scatter-panel">
              <div className="bench-panel-head">
                <h2>{bp.scatterTitle}</h2>
                <span className="bench-scatter-hint">{bp.scatterHint}</span>
              </div>
              <div className="bench-scatter-box">
                <svg viewBox="0 0 460 230" role="img" aria-label={bp.scatterTitle} className="bench-scatter-svg">
                  {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
                    const y = 192 - tick * 168;
                    return (
                      <g key={tick}>
                        <line x1="42" y1={y} x2="444" y2={y} stroke="var(--line)" strokeWidth="1" />
                        <text x="36" y={y + 4} textAnchor="end" className="bench-axis-text">
                          {Math.round(tick * 100)}%
                        </text>
                      </g>
                    );
                  })}
                  {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                    const x = 42 + frac * 402;
                    const val = scatterPoints.maxCost * frac;
                    return (
                      <g key={frac}>
                        <line
                          x1={x}
                          y1="24"
                          x2={x}
                          y2="192"
                          stroke="var(--line)"
                          strokeWidth="1"
                          strokeDasharray="2 3"
                        />
                        <text x={x} y="210" textAnchor="middle" className="bench-axis-text">
                          ${val.toFixed(2)}
                        </text>
                      </g>
                    );
                  })}
                  <text x="243" y="226" textAnchor="middle" className="bench-axis-label">
                    {bp.scatterX}
                  </text>
                  {scatterPoints.points.map((pt) => {
                    const cx = 42 + (pt.cost / scatterPoints.maxCost) * 402;
                    const cy = 192 - pt.pct * 168;
                    const isHovered = hoveredEvalId === pt.cell.evalId;
                    const fill =
                      pt.tone === "good"
                        ? "var(--good)"
                        : pt.tone === "bad"
                          ? "var(--bad)"
                          : pt.tone === "warn"
                            ? "var(--warn)"
                            : "var(--accent)";
                    return (
                      <g
                        key={pt.cell.evalId}
                        className="bench-scatter-pt"
                        onMouseEnter={() => setHoveredEvalId(pt.cell.evalId)}
                        onMouseLeave={() => setHoveredEvalId(null)}
                        onClick={() => openInspector(pt.cell)}
                      >
                        <circle
                          cx={cx}
                          cy={cy}
                          r={isHovered ? 7 : 5}
                          fill={fill}
                          stroke="var(--bg)"
                          strokeWidth="1.5"
                        />
                      </g>
                    );
                  })}
                </svg>

                <div className="bench-scatter-readout" aria-live="polite">
                  {hoveredPoint ? (
                    <>
                      <strong>{hoveredPoint.cell.evalId}</strong>
                      <span>
                        {formatPct(hoveredPoint.pct)} · {formatCost(hoveredPoint.cost)} ·{" "}
                        {formatDuration(hoveredPoint.cell.durationMs)}
                      </span>
                    </>
                  ) : (
                    <span>{bp.scatterHint}</span>
                  )}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Eval Matrix */}
        {activeRun && (
          <section className="bench-matrix-section" aria-label={bp.matrixTitle}>
            <div className="bench-matrix-head">
              <h2>
                {bp.matrixTitle}{" "}
                <code>
                  {filteredCells.length}/{activeRun.cells.length}
                </code>
              </h2>
              <div className="bench-matrix-controls">
                <div className="bench-segmented">
                  <button
                    type="button"
                    className={taskFilter === "all" ? "active" : ""}
                    onClick={() => setTaskFilter("all")}
                  >
                    {bp.filterAll}
                  </button>
                  <button
                    type="button"
                    className={taskFilter === "issues" ? "active" : ""}
                    onClick={() => setTaskFilter("issues")}
                  >
                    {bp.filterIssues}
                  </button>
                  <button
                    type="button"
                    className={taskFilter === "perfect" ? "active" : ""}
                    onClick={() => setTaskFilter("perfect")}
                  >
                    {bp.filterPerfect}
                  </button>
                </div>
                <label className="bench-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={bp.searchPlaceholder}
                  />
                </label>
              </div>
            </div>

            {filteredCells.length === 0 ? (
              <p className="bench-empty">{bp.emptyFilter}</p>
            ) : (
              <div className="bench-table-scroll">
                <table className="bench-matrix">
                  <thead>
                    <tr>
                      <th>{bp.colTask}</th>
                      <th className="is-num">{bp.colScore}</th>
                      <th>{bp.colAssertions}</th>
                      <th className="is-num">{bp.colUsage}</th>
                      <th className="is-num">{bp.colEvidence}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredCells.map((cell) => {
                      const meta = snapshot.evalCatalog[cell.evalId];
                      const earned = cell.scoreEarned;
                      const max = cell.scoreMax;
                      const ratio = earned !== null && max && max > 0 ? earned / max : null;
                      const tone =
                        cell.verdict === "errored" || cell.zeroedByGate
                          ? "bad"
                          : ratio !== null && ratio >= 0.999
                            ? "good"
                            : "warn";

                      return (
                        <tr key={cell.evalId} onClick={() => openInspector(cell)}>
                          <td>
                            <div className="bench-task-cell">
                              <div className="bench-task-title-row">
                                <span className="bench-tag">{cell.domain}</span>
                                <strong>{meta ? pickLocalized(meta.title, locale) : cell.evalId}</strong>
                                {cell.zeroedByGate && <span className="bench-badge bad">GATE 0</span>}
                                {cell.verdict === "errored" && <span className="bench-badge bad">ERRORED</span>}
                              </div>
                              <p>{meta ? pickLocalized(meta.description, locale) : cell.evalId}</p>
                            </div>
                          </td>
                          <td className="is-num">
                            <div className="bench-cell-score">
                              <div className="bench-score-top">
                                <strong className={`tone-${tone}`}>
                                  {earned !== null && max !== null ? `${earned}/${max}` : "—"}
                                </strong>
                                {cell.zeroedByGate && cell.rawScoreEarned !== null && (
                                  <span className="bench-raw-pill">raw {cell.rawScoreEarned}</span>
                                )}
                              </div>
                              <div className="bench-bar-track" aria-hidden="true">
                                <div
                                  className={`bench-bar-fill is-${tone}`}
                                  style={{ width: `${Math.min(100, (ratio ?? 0) * 100)}%` }}
                                />
                              </div>
                            </div>
                          </td>
                          <td>
                            <div className="bench-cell-assertions">
                              <code>
                                {cell.assertionSummary.matched}/{cell.assertionSummary.total}
                              </code>
                              {cell.assertionSummary.rationaleCount > 0 && (
                                <span>· {cell.assertionSummary.rationaleCount} judge</span>
                              )}
                              {cell.diffFileCount > 0 && <span>· {cell.diffFileCount} files</span>}
                            </div>
                          </td>
                          <td className="is-num">
                            <div className="bench-metric-stack">
                              <code>{formatCost(cell.costUSD)}</code>
                              <span>
                                {formatDuration(cell.durationMs)} · {cell.turnCount}t
                              </span>
                            </div>
                          </td>
                          <td className="is-num">
                            <button
                              type="button"
                              className="bench-inspect-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                openInspector(cell);
                              }}
                            >
                              <span>{bp.inspectBtn}</span>
                              <ChevronRight size={14} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* Methodology footer */}
        <section className="bench-methodology">
          <h2>{bp.methodologyTitle}</h2>
          <ul>
            {bp.methodologyPoints.map((point, idx) => (
              <li key={idx}>{point}</li>
            ))}
          </ul>
        </section>
      </main>

      <BenchmarkDrawer
        cell={activeCell}
        evalMeta={activeCell ? (snapshot.evalCatalog[activeCell.evalId] ?? null) : null}
        locale={locale}
        t={bp.drawer}
        onClose={() => setActiveCell(null)}
      />
    </>
  );
}
