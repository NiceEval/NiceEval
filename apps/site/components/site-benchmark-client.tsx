"use client";

import dynamic from "next/dynamic";
import { ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, ChevronRight, Search, Terminal } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatCost,
  formatDuration,
  formatPct,
  formatScore,
  formatTokenBreakdown,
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

const BENCHMARK_REPO_URL = "https://github.com/NiceEval/NiceEval-Eval";

type MainView = "table" | "pareto" | "tasks";
type SortKey = "score" | "tokens" | "cost" | "duration";
type ParetoAxis = "cost" | "tokens";
type TaskFilter = "all" | "issues" | "perfect";

function getRunMeanDuration(run: BenchmarkRun): number | null {
  const count = run.cells.filter((c) => c.durationMs !== null).length;
  if (count === 0) return null;
  return run.totalDurationMs / count;
}

function getRunTotalTokens(run: BenchmarkRun): number {
  return run.tokens.total ?? run.tokens.input + run.tokens.output;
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
  const [view, setView] = useState<MainView>("table");
  const [versionFilter, setVersionFilter] = useState<string>("all");
  const [sortKey, setSortKey] = useState<SortKey>("score");
  const [sortAsc, setSortAsc] = useState(false);
  const [paretoAxis, setParetoAxis] = useState<ParetoAxis>("cost");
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

  // Rank runs strictly by official total score descending (ties share rank)
  const rankMap = useMemo(() => {
    const sortedByScore = snapshot.runs
      .filter((r) => r.family === family && (versionFilter === "all" || r.candidateVersion === versionFilter))
      .sort((a, b) => (b.score.ratio ?? -1) - (a.score.ratio ?? -1));
    const map = new Map<string, number>();
    let prevRatio: number | null = null;
    let prevRank = 1;
    sortedByScore.forEach((run, index) => {
      const r = run.score.ratio ?? -1;
      const rank = prevRatio !== null && Math.abs(r - prevRatio) < 1e-6 ? prevRank : index + 1;
      map.set(run.runId, rank);
      prevRatio = r;
      prevRank = rank;
    });
    return map;
  }, [snapshot.runs, family, versionFilter]);

  const familyRuns = useMemo(() => {
    const list = snapshot.runs.filter(
      (r) => r.family === family && (versionFilter === "all" || r.candidateVersion === versionFilter),
    );
    return [...list].sort((a, b) => {
      const dir = sortAsc ? 1 : -1;
      if (sortKey === "score") {
        return ((a.score.ratio ?? -1) - (b.score.ratio ?? -1)) * dir;
      }
      if (sortKey === "cost") {
        return ((a.costUSD ?? 999_999) - (b.costUSD ?? 999_999)) * dir;
      }
      if (sortKey === "tokens") {
        return (getRunTotalTokens(a) - getRunTotalTokens(b)) * dir;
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
      setSortAsc(key !== "score");
    }
  };

  const openRunTasks = (runId: string) => {
    setSelectedRunId(runId);
    setDomainFilter("all");
    setView("tasks");
  };

  const openInspector = (cell: BenchmarkCell) => {
    setActiveCell(cell);
    track("Inspect Benchmark Attempt", { evalId: cell.evalId, locator: cell.locator ?? "", locale });
  };

  // Pareto scatter plot (full-width canvas)
  const paretoData = useMemo(() => {
    const valid = familyRuns.filter((r) => {
      if (r.score.ratio === null) return false;
      return paretoAxis === "cost" ? r.costUSD !== null : getRunTotalTokens(r) > 0;
    });
    const xValues = valid.map((r) => (paretoAxis === "cost" ? (r.costUSD ?? 0) : getRunTotalTokens(r)));
    const maxX = Math.max(paretoAxis === "cost" ? 5 : 500_000, ...xValues) * 1.18;

    const points = valid.map((run) => ({
      run,
      xVal: paretoAxis === "cost" ? (run.costUSD ?? 0) : getRunTotalTokens(run),
      ratio: run.score.ratio ?? 0,
      agentKey: `${run.agent}::${run.model}`,
    }));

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

    return { points, maxX, trajectories };
  }, [familyRuns, paretoAxis]);

  const hoveredPoint = useMemo(
    () => paretoData.points.find((p) => p.run.runId === hoveredRunId) ?? null,
    [paretoData.points, hoveredRunId],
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

  const harnessCount = snapshot.runs.find((r) => r.family === "harness")?.cells.length ?? 23;
  const installCount = snapshot.runs.find((r) => r.family === "install")?.cells.length ?? 4;
  const exportedDate = snapshot.exportedAt.slice(0, 10);

  const SortIcon = ({ col }: { col: SortKey }) =>
    sortKey === col ? sortAsc ? <ArrowUp size={12} /> : <ArrowDown size={12} /> : <ArrowUpDown size={12} />;

  return (
    <>
      <Header locale={locale} t={t} route={{ name: "benchmark" }} />
      <main className="bench-page shell">
        {/* Centered minimal hero (tbench.ai proportions) */}
        <section className="bench-hero-center">
          <h1>{bp.title}</h1>
          <p className="bench-subtitle">{bp.intent}</p>
          <div className="bench-hero-actions">
            <a
              className="bench-btn-primary"
              href={BENCHMARK_REPO_URL}
              target="_blank"
              rel="noreferrer"
              onClick={() => track("Click Benchmark Repo", { locale })}
            >
              <span>{bp.ctaRun}</span>
              <Terminal size={14} />
            </a>
            <button
              type="button"
              className="bench-btn-secondary"
              onClick={() => {
                setView("tasks");
                track("Click View Tasks CTA", { locale });
              }}
            >
              <span>{bp.ctaTasks}</span>
              <ArrowRight size={14} />
            </button>
          </div>
        </section>

        {/* Single compact control bar */}
        <section className="bench-bar" aria-label="Benchmark controls">
          <div className="bench-bar-left">
            <div className="bench-segmented" role="tablist" aria-label="Benchmark suite">
              <button
                type="button"
                role="tab"
                aria-selected={family === "harness"}
                className={family === "harness" ? "active" : ""}
                onClick={() => handleFamilyChange("harness")}
              >
                {bp.suiteHarness} <span className="bench-count">{harnessCount}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={family === "install"}
                className={family === "install" ? "active" : ""}
                onClick={() => handleFamilyChange("install")}
              >
                {bp.suiteInstall} <span className="bench-count">{installCount}</span>
              </button>
            </div>
          </div>

          <div className="bench-bar-right">
            <label className="bench-select-wrap">
              <select
                aria-label={bp.colVersion}
                value={versionFilter}
                onChange={(e) => setVersionFilter(e.target.value)}
              >
                <option value="all">{bp.allVersions}</option>
                {availableVersions.map((ver) => (
                  <option key={ver} value={ver}>
                    v{ver}
                  </option>
                ))}
              </select>
            </label>

            <div className="bench-view-tabs" role="tablist" aria-label="Display mode">
              <button
                type="button"
                role="tab"
                aria-selected={view === "table"}
                className={view === "table" ? "active" : ""}
                onClick={() => setView("table")}
              >
                {bp.viewTable}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "pareto"}
                className={view === "pareto" ? "active" : ""}
                onClick={() => setView("pareto")}
              >
                {bp.viewPareto}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === "tasks"}
                className={view === "tasks" ? "active" : ""}
                onClick={() => setView("tasks")}
              >
                {bp.viewTasks}
              </button>
            </div>
          </div>
        </section>

        {/* Primary Stage 1: Clean Monochrome Leaderboard Table */}
        {view === "table" && (
          <section className="bench-stage" aria-label="Leaderboard">
            <div className="bench-table-scroll">
              <table className="bench-lb">
                <thead>
                  <tr>
                    <th className="col-rank">{bp.colRank}</th>
                    <th>{bp.colModel}</th>
                    <th>{bp.colAgent}</th>
                    <th>{bp.colVersion}</th>
                    <th className="col-score">
                      <button type="button" className="bench-sort-btn" onClick={() => handleSort("score")}>
                        <span>{bp.colScore}</span>
                        <SortIcon col="score" />
                      </button>
                    </th>
                    <th className="is-num">
                      <button type="button" className="bench-sort-btn" onClick={() => handleSort("tokens")}>
                        <span>{bp.colTokens}</span>
                        <SortIcon col="tokens" />
                      </button>
                    </th>
                    <th className="is-num">
                      <button type="button" className="bench-sort-btn" onClick={() => handleSort("cost")}>
                        <span>{bp.colCost}</span>
                        <SortIcon col="cost" />
                      </button>
                    </th>
                    <th className="is-num">
                      <button type="button" className="bench-sort-btn" onClick={() => handleSort("duration")}>
                        <span>{bp.colTime}</span>
                        <SortIcon col="duration" />
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {familyRuns.map((run) => {
                    const rank = rankMap.get(run.runId) ?? 1;
                    const ratio = run.score.ratio ?? 0;
                    const totalTokens = getRunTotalTokens(run);
                    const meanDuration = getRunMeanDuration(run);
                    return (
                      <tr key={run.runId} onClick={() => openRunTasks(run.runId)}>
                        <td className="col-rank">{rank}</td>
                        <td className="col-model">
                          <strong>{run.model}</strong>
                          {run.reasoningEffort && <span className="bench-effort">({run.reasoningEffort})</span>}
                        </td>
                        <td className="col-agent">{run.agent}</td>
                        <td className="col-ver">
                          <code>{run.candidateVersion ? `v${run.candidateVersion}` : "—"}</code>
                        </td>
                        <td className="col-score">
                          <div className="bench-lb-score">
                            <span className="bench-lb-pct">{formatPct(run.score.ratio)}</span>
                            <span className="bench-lb-pts">
                              {formatScore(run.score.earned)}/{formatScore(run.score.possible)}
                            </span>
                            <div className="bench-lb-bar" aria-hidden="true">
                              <div className="bench-lb-bar-fill" style={{ width: `${Math.min(100, ratio * 100)}%` }} />
                            </div>
                          </div>
                        </td>
                        <td className="is-num col-mono" title={formatTokenBreakdown(run.tokens, locale)}>
                          {formatTokens(totalTokens)}
                        </td>
                        <td className="is-num col-mono">{formatCost(run.costUSD)}</td>
                        <td className="is-num col-mono">{formatDuration(meanDuration)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Primary Stage 2: Full-width Pareto Frontier Canvas */}
        {view === "pareto" && (
          <section className="bench-stage bench-pareto-stage" aria-label={bp.viewPareto}>
            <div className="bench-pareto-head">
              <span className="bench-pareto-hint">{bp.paretoHint}</span>
              <div className="bench-segmented">
                <button
                  type="button"
                  className={paretoAxis === "cost" ? "active" : ""}
                  onClick={() => setParetoAxis("cost")}
                >
                  {bp.paretoXCost}
                </button>
                <button
                  type="button"
                  className={paretoAxis === "tokens" ? "active" : ""}
                  onClick={() => setParetoAxis("tokens")}
                >
                  {bp.paretoXTokens}
                </button>
              </div>
            </div>

            <div className="bench-pareto-canvas">
              <svg viewBox="0 0 920 380" role="img" aria-label={bp.viewPareto} className="bench-pareto-svg">
                {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
                  const y = 326 - tick * 284;
                  return (
                    <g key={tick}>
                      <line x1="64" y1={y} x2="890" y2={y} stroke="var(--line)" strokeWidth="1" />
                      <text x="54" y={y + 4} textAnchor="end" className="bench-axis-text">
                        {Math.round(tick * 100)}%
                      </text>
                    </g>
                  );
                })}
                {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                  const x = 64 + frac * 826;
                  const val = paretoData.maxX * frac;
                  const label = paretoAxis === "cost" ? `$${val.toFixed(1)}` : formatTokens(val);
                  return (
                    <g key={frac}>
                      <line x1={x} y1="42" x2={x} y2="326" stroke="var(--line)" strokeWidth="1" strokeDasharray="2 4" />
                      <text x={x} y="348" textAnchor="middle" className="bench-axis-text">
                        {label}
                      </text>
                    </g>
                  );
                })}
                <text x="477" y="372" textAnchor="middle" className="bench-axis-label">
                  {paretoAxis === "cost" ? bp.paretoAxisCost : bp.paretoAxisTokens}
                </text>

                {paretoData.trajectories.map((traj, idx) => (
                  <polyline
                    key={idx}
                    fill="none"
                    stroke="var(--soft)"
                    strokeWidth="1.5"
                    strokeDasharray="4 4"
                    points={traj
                      .map((pt) => {
                        const x = 64 + (pt.xVal / paretoData.maxX) * 826;
                        const y = 326 - pt.ratio * 284;
                        return `${x},${y}`;
                      })
                      .join(" ")}
                  />
                ))}

                {paretoData.points.map((pt) => {
                  const cx = 64 + (pt.xVal / paretoData.maxX) * 826;
                  const cy = 326 - pt.ratio * 284;
                  const isHovered = hoveredRunId === pt.run.runId;
                  return (
                    <g
                      key={pt.run.runId}
                      className="bench-scatter-pt"
                      onMouseEnter={() => setHoveredRunId(pt.run.runId)}
                      onMouseLeave={() => setHoveredRunId(null)}
                      onClick={() => openRunTasks(pt.run.runId)}
                    >
                      <circle
                        cx={cx}
                        cy={cy}
                        r={isHovered ? 7.5 : 5.5}
                        fill="var(--text)"
                        stroke="var(--bg)"
                        strokeWidth="2"
                      />
                      <text x={cx} y={Math.max(24, cy - 13)} textAnchor="middle" className="bench-pareto-label">
                        {pt.run.model} · v{pt.run.candidateVersion ?? "—"}
                      </text>
                    </g>
                  );
                })}
              </svg>

              <div className="bench-scatter-readout" aria-live="polite">
                {hoveredPoint ? (
                  <>
                    <strong>
                      {hoveredPoint.run.model} ({hoveredPoint.run.agent}) · v{hoveredPoint.run.candidateVersion}
                    </strong>
                    <span>
                      {formatPct(hoveredPoint.ratio)} ({formatScore(hoveredPoint.run.score.earned)}/
                      {formatScore(hoveredPoint.run.score.possible)}) · {formatCost(hoveredPoint.run.costUSD)} ·{" "}
                      {formatTokens(getRunTotalTokens(hoveredPoint.run))}
                    </span>
                  </>
                ) : activeRun ? (
                  <>
                    <strong>
                      {activeRun.model} ({activeRun.agent}) · v{activeRun.candidateVersion}
                    </strong>
                    <span>
                      {formatPct(activeRun.score.ratio)} ({formatScore(activeRun.score.earned)}/
                      {formatScore(activeRun.score.possible)}) · {formatCost(activeRun.costUSD)} ·{" "}
                      {formatTokens(getRunTotalTokens(activeRun))}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
          </section>
        )}

        {/* Primary Stage 3: Task Matrix & On-demand Attempt Evidence */}
        {view === "tasks" && activeRun && (
          <section className="bench-stage bench-tasks-stage" aria-label={bp.viewTasks}>
            <div className="bench-tasks-bar">
              <div className="bench-tasks-bar-left">
                {familyRuns.length > 1 ? (
                  <label className="bench-select-wrap">
                    <select
                      aria-label={bp.colModel}
                      value={activeRun.runId}
                      onChange={(e) => setSelectedRunId(e.target.value)}
                    >
                      {familyRuns.map((r) => (
                        <option key={r.runId} value={r.runId}>
                          {r.model} · {r.agent} · v{r.candidateVersion} ({formatPct(r.score.ratio)})
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <div className="bench-run-pill">
                    <strong>{activeRun.model}</strong>
                    <span>{activeRun.agent}</span>
                    <code>v{activeRun.candidateVersion}</code>
                    <code className="bench-run-pill-score">
                      {formatPct(activeRun.score.ratio)} ({formatScore(activeRun.score.earned)}/
                      {formatScore(activeRun.score.possible)})
                    </code>
                  </div>
                )}

                {family === "harness" && (
                  <div className="bench-domain-strip">
                    <button
                      type="button"
                      className={`bench-domain-chip ${domainFilter === "all" ? "active" : ""}`}
                      onClick={() => setDomainFilter("all")}
                    >
                      {bp.domainsAll}
                    </button>
                    {activeRun.domainScores.map((d) => (
                      <button
                        type="button"
                        key={d.domain}
                        className={`bench-domain-chip ${domainFilter === d.domain ? "active" : ""}`}
                        onClick={() => setDomainFilter(domainFilter === d.domain ? "all" : d.domain)}
                      >
                        <span>{d.domain}</span>
                        <code>
                          {formatScore(d.earned)}/{formatScore(d.possible)}
                        </code>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="bench-tasks-bar-right">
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
                  <Search size={13} aria-hidden="true" />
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
                      const isBad = cell.verdict === "errored" || cell.zeroedByGate;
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
                              <strong className={isBad ? "tone-bad" : ""}>
                                {earned !== null && max !== null ? `${formatScore(earned)}/${formatScore(max)}` : "—"}
                              </strong>
                              <div className="bench-lb-bar is-sm" aria-hidden="true">
                                <div
                                  className={`bench-lb-bar-fill ${isBad ? "is-bad" : ""}`}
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
                              <ChevronRight size={13} />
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

        <footer className="bench-footer">
          <p>{bp.footerNote}</p>
          <code>Updated {exportedDate}</code>
        </footer>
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
