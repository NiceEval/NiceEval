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

type SortKey = "score" | "version" | "cost" | "tokens" | "duration";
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
  const [versionFilter, setVersionFilter] = useState<string>("all");
  const [sortKey, setSortKey] = useState<SortKey>("score");
  const [sortAsc, setSortAsc] = useState(false);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [domainFilter, setDomainFilter] = useState<string>("all");
  const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
  const [search, setSearch] = useState("");
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);
  const [activeCell, setActiveCell] = useState<BenchmarkCell | null>(null);

  const availableVersions = useMemo(() => {
    const versions = new Set<string>();
    for (const run of snapshot.runs) {
      if (run.family === family && run.candidateVersion) {
        versions.add(run.candidateVersion);
      }
    }
    return [...versions].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  }, [snapshot.runs, family]);

  const familyRuns = useMemo(() => {
    const list = snapshot.runs.filter(
      (r) => r.family === family && (versionFilter === "all" || r.candidateVersion === versionFilter),
    );
    return [...list].sort((a, b) => {
      const dir = sortAsc ? 1 : -1;
      if (sortKey === "score") {
        return ((a.score.ratio ?? -1) - (b.score.ratio ?? -1)) * dir;
      }
      if (sortKey === "version") {
        return (a.candidateVersion ?? "").localeCompare(b.candidateVersion ?? "", undefined, { numeric: true }) * dir;
      }
      if (sortKey === "cost") {
        return ((a.costUSD ?? 999) - (b.costUSD ?? 999)) * dir;
      }
      if (sortKey === "tokens") {
        return ((getRunMeanTokens(a) ?? 999_999_999) - (getRunMeanTokens(b) ?? 999_999_999)) * dir;
      }
      return ((getRunMeanDuration(a) ?? 999_999_999) - (getRunMeanDuration(b) ?? 999_999_999)) * dir;
    });
  }, [snapshot.runs, family, versionFilter, sortKey, sortAsc]);

  const activeRun: BenchmarkRun | null = useMemo(() => {
    if (familyRuns.length === 0) return null;
    return familyRuns.find((r) => r.runId === selectedRunId) ?? familyRuns[0];
  }, [familyRuns, selectedRunId]);

  const handleFamilyChange = (next: BenchmarkFamily) => {
    setFamily(next);
    setVersionFilter("all");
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
      setSortAsc(key !== "score" && key !== "version");
    }
  };

  // Run-level Cost vs. Total Score scatter data + per-agent version progression lines
  const runScatter = useMemo(() => {
    const valid = familyRuns.filter((r) => r.costUSD !== null && r.score.ratio !== null);
    const maxCost = Math.max(5, ...valid.map((r) => r.costUSD ?? 0)) * 1.15;
    const points = valid.map((run) => {
      const ratio = run.score.ratio ?? 0;
      const tone = ratio >= 0.8 ? "good" : ratio >= 0.5 ? "warn" : "bad";
      return {
        run,
        cost: run.costUSD ?? 0,
        ratio,
        tone,
        agentKey: `${run.agent}::${run.model}`,
      };
    });

    const byAgent = new Map<string, typeof points>();
    for (const pt of points) {
      const group = byAgent.get(pt.agentKey) ?? [];
      group.push(pt);
      byAgent.set(pt.agentKey, group);
    }
    const trajectories: Array<typeof points> = [];
    for (const group of byAgent.values()) {
      if (group.length > 1) {
        trajectories.push(
          [...group].sort((a, b) =>
            (a.run.candidateVersion ?? "").localeCompare(b.run.candidateVersion ?? "", undefined, { numeric: true }),
          ),
        );
      }
    }

    return { points, maxCost, trajectories };
  }, [familyRuns]);

  const hoveredRunPoint = useMemo(
    () => runScatter.points.find((p) => p.run.runId === hoveredRunId) ?? null,
    [runScatter.points, hoveredRunId],
  );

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

  const primaryCandidate = availableVersions[0] ?? "—";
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

          <div className="bench-mode-toggle" role="group" aria-label={bp.versionFilterLabel}>
            <span className="bench-mode-label">{bp.versionFilterLabel}</span>
            <div className="bench-segmented">
              <button
                type="button"
                aria-pressed={versionFilter === "all"}
                className={versionFilter === "all" ? "active" : ""}
                onClick={() => setVersionFilter("all")}
              >
                {bp.allVersions}
              </button>
              {availableVersions.map((ver) => (
                <button
                  type="button"
                  key={ver}
                  aria-pressed={versionFilter === ver}
                  className={versionFilter === ver ? "active" : ""}
                  onClick={() => setVersionFilter(ver)}
                >
                  <code>v{ver}</code>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* Primary View: NiceEval Version × Agent Total Score Leaderboard */}
        <section className="bench-leaderboard-wrap" aria-label="Leaderboard">
          <div className="bench-table-scroll">
            <table className="bench-leaderboard">
              <thead>
                <tr>
                  <th>
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("version")}>
                      <span>{bp.colVersion}</span>
                      {sortKey === "version" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                  <th>{bp.colAgent}</th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("score")}>
                      <span>{bp.colScore}</span>
                      {sortKey === "score" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                  <th>{bp.colCoverage}</th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("cost")}>
                      <span>{bp.colCost}</span>
                      {sortKey === "cost" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
                    </button>
                  </th>
                  <th className="is-num">
                    <button type="button" className="bench-sort-btn" onClick={() => handleSort("tokens")}>
                      <span>{bp.colTokens}</span>
                      {sortKey === "tokens" && (sortAsc ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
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
                  const meanTokens = getRunMeanTokens(run);
                  const meanCost = getRunMeanCost(run);
                  const meanDuration = getRunMeanDuration(run);
                  const totalTokens = run.tokens.input + run.tokens.output;
                  const tone =
                    ratio !== null && ratio >= 0.8 ? "good" : ratio !== null && ratio >= 0.5 ? "warn" : "bad";

                  return (
                    <tr
                      key={run.runId}
                      className={selected ? "is-selected" : ""}
                      onClick={() => setSelectedRunId(run.runId)}
                    >
                      <td>
                        <code className="bench-ver-badge">
                          {run.candidateVersion ? `v${run.candidateVersion}` : "—"}
                        </code>
                      </td>
                      <td>
                        <div className="bench-agent-cell">
                          <strong>{pickLocalized(run.label, locale)}</strong>
                          <div className="bench-agent-sub">
                            <code>{run.experimentId}</code>
                            {run.reasoningEffort && <span>· {run.reasoningEffort}</span>}
                          </div>
                        </div>
                      </td>
                      <td className="is-num">
                        <div className="bench-score-cell">
                          <div className="bench-score-top">
                            <strong className={`is-${tone}`}>{formatPct(ratio)}</strong>
                            <code>
                              {run.score.earned}/{run.score.possible}
                            </code>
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
                        <div className="bench-cov-cell">
                          <span>
                            {run.coverage.observed}/{run.coverage.expected}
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
                          <code>{formatCost(run.costUSD)}</code>
                          <span>
                            {formatCost(meanCost)}
                            {bp.perEvalSuffix}
                          </span>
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

        {/* Version × Agent Visual Comparison */}
        <section className="bench-viz-grid">
          <div className="bench-panel">
            <div className="bench-panel-head">
              <h2>{bp.compareBarTitle}</h2>
              <span className="bench-scatter-hint">{bp.compareBarHint}</span>
            </div>
            <div className="bench-compare-bars">
              {familyRuns.map((run) => {
                const ratio = run.score.ratio ?? 0;
                const selected = activeRun?.runId === run.runId;
                const tone = ratio >= 0.8 ? "good" : ratio >= 0.5 ? "warn" : "bad";
                return (
                  <button
                    type="button"
                    key={run.runId}
                    className={`bench-compare-row ${selected ? "active" : ""}`}
                    onClick={() => setSelectedRunId(run.runId)}
                  >
                    <div className="bench-compare-meta">
                      <div className="bench-compare-name">
                        <code className="bench-ver-badge">
                          {run.candidateVersion ? `v${run.candidateVersion}` : "—"}
                        </code>
                        <strong>{pickLocalized(run.label, locale)}</strong>
                      </div>
                      <div className="bench-compare-nums">
                        <strong className={`is-${tone}`}>{formatPct(run.score.ratio)}</strong>
                        <code>
                          {run.score.earned}/{run.score.possible}
                        </code>
                      </div>
                    </div>
                    <div className="bench-compare-track" aria-hidden="true">
                      <div
                        className={`bench-bar-fill is-${tone}`}
                        style={{ width: `${Math.min(100, ratio * 100)}%` }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="bench-panel bench-scatter-panel">
            <div className="bench-panel-head">
              <h2>{bp.compareScatterTitle}</h2>
              <span className="bench-scatter-hint">{bp.compareScatterHint}</span>
            </div>
            <div className="bench-scatter-box">
              <svg viewBox="0 0 460 230" role="img" aria-label={bp.compareScatterTitle} className="bench-scatter-svg">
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
                  const val = runScatter.maxCost * frac;
                  return (
                    <g key={frac}>
                      <line x1={x} y1="24" x2={x} y2="192" stroke="var(--line)" strokeWidth="1" strokeDasharray="2 3" />
                      <text x={x} y="210" textAnchor="middle" className="bench-axis-text">
                        ${val.toFixed(1)}
                      </text>
                    </g>
                  );
                })}
                <text x="243" y="226" textAnchor="middle" className="bench-axis-label">
                  {bp.scatterX}
                </text>

                {runScatter.trajectories.map((traj, idx) => (
                  <polyline
                    key={idx}
                    fill="none"
                    stroke="var(--line-strong)"
                    strokeWidth="1.5"
                    strokeDasharray="4 3"
                    points={traj
                      .map((pt) => {
                        const x = 42 + (pt.cost / runScatter.maxCost) * 402;
                        const y = 192 - pt.ratio * 168;
                        return `${x},${y}`;
                      })
                      .join(" ")}
                  />
                ))}

                {runScatter.points.map((pt) => {
                  const cx = 42 + (pt.cost / runScatter.maxCost) * 402;
                  const cy = 192 - pt.ratio * 168;
                  const isSelected = activeRun?.runId === pt.run.runId;
                  const isHovered = hoveredRunId === pt.run.runId;
                  const fill = pt.tone === "good" ? "var(--good)" : pt.tone === "warn" ? "var(--warn)" : "var(--bad)";
                  return (
                    <g
                      key={pt.run.runId}
                      className="bench-scatter-pt"
                      onMouseEnter={() => setHoveredRunId(pt.run.runId)}
                      onMouseLeave={() => setHoveredRunId(null)}
                      onClick={() => setSelectedRunId(pt.run.runId)}
                    >
                      {isSelected && <circle cx={cx} cy={cy} r={10} fill="none" stroke="var(--text)" strokeWidth="1" />}
                      <circle
                        cx={cx}
                        cy={cy}
                        r={isHovered || isSelected ? 6.5 : 5.5}
                        fill={fill}
                        stroke="var(--bg)"
                        strokeWidth="1.5"
                      />
                      <text x={cx} y={Math.max(18, cy - 11)} textAnchor="middle" className="bench-axis-text">
                        {pt.run.candidateVersion ? `v${pt.run.candidateVersion}` : pt.run.agent}
                      </text>
                    </g>
                  );
                })}
              </svg>

              <div className="bench-scatter-readout" aria-live="polite">
                {hoveredRunPoint ? (
                  <>
                    <strong>
                      v{hoveredRunPoint.run.candidateVersion} · {pickLocalized(hoveredRunPoint.run.label, locale)}
                    </strong>
                    <span>
                      {formatPct(hoveredRunPoint.ratio)} ({hoveredRunPoint.run.score.earned}/
                      {hoveredRunPoint.run.score.possible}) · {formatCost(hoveredRunPoint.cost)}
                    </span>
                  </>
                ) : activeRun ? (
                  <>
                    <strong>
                      v{activeRun.candidateVersion} · {pickLocalized(activeRun.label, locale)}
                    </strong>
                    <span>
                      {formatPct(activeRun.score.ratio)} ({activeRun.score.earned}/{activeRun.score.possible}) ·{" "}
                      {formatCost(activeRun.costUSD)}
                    </span>
                  </>
                ) : (
                  <span>{bp.compareScatterHint}</span>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Secondary Section: Drill-down for Selected (Version × Agent) Run */}
        {activeRun && (
          <section className="bench-matrix-section" aria-label={bp.drilldownTitle}>
            <div className="bench-drilldown-banner">
              <div>
                <h2>{bp.drilldownTitle}</h2>
                <p>
                  {bp.drilldownSubtitle} <code>niceeval@{activeRun.candidateVersion ?? "—"}</code> ·{" "}
                  <strong>{pickLocalized(activeRun.label, locale)}</strong>
                </p>
              </div>
              {family === "harness" && (
                <div className="bench-domain-strip">
                  <button
                    type="button"
                    className={`bench-domain-chip ${domainFilter === "all" ? "active" : ""}`}
                    onClick={() => setDomainFilter("all")}
                  >
                    <span>{bp.domainsAll}</span>
                    <code>
                      {activeRun.score.earned}/{activeRun.score.possible}
                    </code>
                  </button>
                  {activeRun.domainScores.map((d) => {
                    const active = domainFilter === d.domain;
                    return (
                      <button
                        type="button"
                        key={d.domain}
                        className={`bench-domain-chip ${active ? "active" : ""}`}
                        onClick={() => setDomainFilter(active ? "all" : d.domain)}
                      >
                        <span>{d.domain}</span>
                        <code>
                          {d.earned}/{d.possible}
                        </code>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="bench-matrix-head">
              <h3>
                {bp.matrixTitle}{" "}
                <code>
                  {filteredCells.length}/{activeRun.cells.length}
                </code>
              </h3>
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
