"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Check, ChevronDown, ChevronRight, Clipboard, FileDiff, Layers, Terminal, Timer, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatCost,
  formatDuration,
  formatTokens,
  type AttemptAssertion,
  type AttemptDetail,
  type BenchmarkCell,
  type EvalCatalogEntry,
  pickLocalized,
} from "../lib/benchmarks";
import type { BenchmarkDictionary, Locale } from "../lib/content";

type DrawerTab = "assertions" | "trace" | "timing" | "diff";

const detailCache = new Map<string, AttemptDetail>();

export default function BenchmarkDrawer({
  cell,
  evalMeta,
  locale,
  t,
  onClose,
}: {
  cell: BenchmarkCell | null;
  evalMeta: EvalCatalogEntry | null;
  locale: Locale;
  t: BenchmarkDictionary["benchmarkPage"]["drawer"];
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<AttemptDetail | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [tab, setTab] = useState<DrawerTab>("assertions");
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [selectedDiffIdx, setSelectedDiffIdx] = useState(0);
  const [expandedTraceIds, setExpandedTraceIds] = useState<Record<string, boolean>>({});
  const [copiedCli, setCopiedCli] = useState(false);

  useEffect(() => {
    setTab("assertions");
    setOnlyIssues(false);
    setSelectedDiffIdx(0);
    setExpandedTraceIds({});
    setCopiedCli(false);

    if (!cell?.detailFile) {
      setDetail(null);
      setStatus(cell ? "error" : "idle");
      return;
    }

    const cached = detailCache.get(cell.detailFile);
    if (cached) {
      setDetail(cached);
      setStatus("ready");
      return;
    }

    let cancelled = false;
    setDetail(null);
    setStatus("loading");

    fetch(cell.detailFile)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<AttemptDetail>;
      })
      .then((data) => {
        if (cancelled) return;
        detailCache.set(cell.detailFile!, data);
        setDetail(data);
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });

    return () => {
      cancelled = true;
    };
  }, [cell]);

  const groupedAssertions = useMemo(() => {
    if (!detail) return [];
    const filtered = onlyIssues
      ? detail.assertions.filter(
          (a) =>
            a.gate === "failed" ||
            a.result !== "matched" ||
            (a.points !== null && a.earned !== null && a.earned < a.points),
        )
      : detail.assertions;

    const groups = new Map<string, AttemptAssertion[]>();
    for (const a of filtered) {
      const key = a.groupPath.length > 0 ? a.groupPath.join(" / ") : "";
      const list = groups.get(key) ?? [];
      list.push(a);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [detail, onlyIssues]);

  const copyCliCommand = async () => {
    if (!cell?.locator || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(`niceeval show ${cell.locator}`);
      setCopiedCli(true);
      setTimeout(() => setCopiedCli(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  const toggleTraceItem = (id: string) => {
    setExpandedTraceIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const totalTokens =
    cell && (cell.inputTokens !== null || cell.outputTokens !== null)
      ? (cell.inputTokens ?? 0) + (cell.outputTokens ?? 0)
      : null;

  const activeDiffFile = detail?.diff.files[selectedDiffIdx] ?? null;

  return (
    <Dialog.Root open={cell !== null} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="bench-drawer-overlay" />
        <Dialog.Content className="bench-drawer" aria-describedby={undefined}>
          {cell && (
            <>
              <div className="bench-drawer-head">
                <div className="bench-drawer-title-wrap">
                  <div className="bench-drawer-kicker">
                    <span className="bench-tag">{cell.domain}</span>
                    {cell.locator && <code className="bench-locator">{cell.locator}</code>}
                    {cell.zeroedByGate && <span className="bench-badge bad">{t.gateFailedBadge}</span>}
                    {cell.verdict === "errored" && <span className="bench-badge bad">ERRORED</span>}
                  </div>
                  <Dialog.Title className="bench-drawer-title">
                    {evalMeta ? pickLocalized(evalMeta.title, locale) : cell.evalId}
                  </Dialog.Title>
                  <p className="bench-drawer-desc">
                    {evalMeta ? pickLocalized(evalMeta.description, locale) : cell.evalId}
                  </p>
                </div>
                <Dialog.Close className="bench-drawer-close" aria-label={t.close}>
                  <X size={18} />
                </Dialog.Close>
              </div>

              <div className="bench-drawer-metrics">
                <div className="bench-drawer-metric">
                  <span>Score</span>
                  <strong className={cell.zeroedByGate || cell.verdict === "errored" ? "is-bad" : "is-good"}>
                    {cell.scoreEarned !== null && cell.scoreMax !== null
                      ? `${cell.scoreEarned} / ${cell.scoreMax}`
                      : "—"}
                  </strong>
                  {cell.zeroedByGate && cell.rawScoreEarned !== null && (
                    <em title={t.rawScoreNote}>raw {cell.rawScoreEarned}</em>
                  )}
                </div>
                <div className="bench-drawer-metric">
                  <span>Cost</span>
                  <strong>{formatCost(cell.costUSD)}</strong>
                </div>
                <div className="bench-drawer-metric">
                  <span>Time</span>
                  <strong>{formatDuration(cell.durationMs)}</strong>
                </div>
                <div className="bench-drawer-metric">
                  <span>Tokens</span>
                  <strong>{formatTokens(totalTokens)}</strong>
                </div>
                {cell.locator && (
                  <button type="button" className="bench-cli-copy" onClick={copyCliCommand}>
                    {copiedCli ? <Check size={14} /> : <Clipboard size={14} />}
                    <span>{copiedCli ? t.copiedCli : t.copyCli}</span>
                  </button>
                )}
              </div>

              <div className="bench-drawer-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "assertions"}
                  className={tab === "assertions" ? "active" : ""}
                  onClick={() => setTab("assertions")}
                >
                  <Layers size={14} />
                  <span>{t.tabAssertions}</span>
                  <em>{detail ? detail.assertions.length : cell.assertionSummary.total}</em>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "trace"}
                  className={tab === "trace" ? "active" : ""}
                  onClick={() => setTab("trace")}
                >
                  <Terminal size={14} />
                  <span>{t.tabTrace}</span>
                  <em>{detail ? detail.trace.items.length : cell.turnCount}</em>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "timing"}
                  className={tab === "timing" ? "active" : ""}
                  onClick={() => setTab("timing")}
                >
                  <Timer size={14} />
                  <span>{t.tabTiming}</span>
                  {detail && <em>{detail.timing.activities.length}</em>}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "diff"}
                  className={tab === "diff" ? "active" : ""}
                  onClick={() => setTab("diff")}
                >
                  <FileDiff size={14} />
                  <span>{t.tabDiff}</span>
                  <em>{detail ? detail.diff.totalFiles : cell.diffFileCount}</em>
                </button>
              </div>

              <div className="bench-drawer-body">
                {status === "loading" && <p className="bench-drawer-state">{t.loading}</p>}
                {status === "error" && <p className="bench-drawer-state is-bad">{t.loadFailed}</p>}

                {status === "ready" && detail && (
                  <>
                    {detail.diagnostics.length > 0 && (
                      <div className="bench-diag-box">
                        <div className="bench-diag-head">{t.diagnosticsTitle}</div>
                        {detail.diagnostics.map((d, i) => (
                          <pre key={i} className="bench-diag-msg">
                            {d.code ? `[${d.code}] ` : ""}
                            {d.message}
                          </pre>
                        ))}
                      </div>
                    )}

                    {tab === "assertions" && (
                      <div className="bench-assertions-pane">
                        <div className="bench-pane-bar">
                          <div className="bench-segmented">
                            <button
                              type="button"
                              className={!onlyIssues ? "active" : ""}
                              onClick={() => setOnlyIssues(false)}
                            >
                              {t.allItems} ({detail.assertions.length})
                            </button>
                            <button
                              type="button"
                              className={onlyIssues ? "active" : ""}
                              onClick={() => setOnlyIssues(true)}
                            >
                              {t.onlyIssues}
                            </button>
                          </div>
                        </div>

                        {groupedAssertions.length === 0 ? (
                          <p className="bench-drawer-state">{t.noAssertions}</p>
                        ) : (
                          groupedAssertions.map(([group, items]) => (
                            <div className="bench-assertion-group" key={group || "__root"}>
                              {group && <h4 className="bench-group-title">{group}</h4>}
                              <div className="bench-assertion-list">
                                {items.map((a) => {
                                  const isGateFail = a.gate === "failed";
                                  const isMismatch = a.result !== "matched";
                                  const isPartial =
                                    a.points !== null && a.earned !== null && a.earned > 0 && a.earned < a.points;
                                  const isZeroScore = a.points !== null && a.points > 0 && a.earned === 0;
                                  const tone =
                                    isGateFail || isMismatch || isZeroScore ? "bad" : isPartial ? "warn" : "good";
                                  return (
                                    <article className={`bench-assertion-card tone-${tone}`} key={a.entryId}>
                                      <div className="bench-assertion-head">
                                        <div className="bench-assertion-label-wrap">
                                          <span className={`bench-dot tone-${tone}`} aria-hidden="true" />
                                          <span className="bench-assertion-label">{a.label}</span>
                                          {isGateFail && <span className="bench-badge bad">{t.gateFailedBadge}</span>}
                                          {a.gate === "passed" && (
                                            <span className="bench-badge neutral">{t.gatePassedBadge}</span>
                                          )}
                                        </div>
                                        <div className="bench-assertion-score">
                                          {a.points !== null && a.earned !== null ? (
                                            <code className={`tone-${tone}`}>
                                              {a.earned} / {a.points}
                                            </code>
                                          ) : (
                                            <code className={`tone-${tone}`}>{a.result}</code>
                                          )}
                                        </div>
                                      </div>
                                      {a.reason && <div className="bench-assertion-reason">{a.reason}</div>}
                                      {a.rationale && (
                                        <div className="bench-rationale">
                                          <span className="bench-rationale-kicker">{t.rationaleLabel}</span>
                                          <p>{a.rationale}</p>
                                        </div>
                                      )}
                                      {a.citations.length > 0 && (
                                        <div className="bench-citations">
                                          <span>{t.citationsLabel}: </span>
                                          {a.citations.map((c, idx) => (
                                            <code key={idx}>{c}</code>
                                          ))}
                                        </div>
                                      )}
                                    </article>
                                  );
                                })}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    )}

                    {tab === "trace" && (
                      <div className="bench-trace-pane">
                        <div className="bench-trace-meta">
                          <span>{detail.trace.turnCount} turns</span>
                          <span>{detail.trace.totalItemCount} items</span>
                          {detail.trace.otlpEventCount > 0 && (
                            <span>
                              {detail.trace.otlpEventCount.toLocaleString()} {t.otlpEvents}
                            </span>
                          )}
                        </div>
                        {detail.trace.items.length === 0 ? (
                          <p className="bench-drawer-state">{t.noTrace}</p>
                        ) : (
                          <div className="bench-trace-list">
                            {detail.trace.items.map((item) => {
                              if (item.kind === "message") {
                                const isAssistant = item.role === "assistant";
                                return (
                                  <div
                                    key={item.itemId}
                                    className={`bench-trace-msg ${isAssistant ? "is-assistant" : "is-user"}`}
                                  >
                                    <div className="bench-trace-msg-head">
                                      <span>{item.role}</span>
                                      <span>#{item.sequence}</span>
                                    </div>
                                    <pre className="bench-trace-text">{item.text}</pre>
                                    {item.truncated && <span className="bench-trunc-note">{t.truncatedNote}</span>}
                                  </div>
                                );
                              }

                              const expanded = Boolean(expandedTraceIds[item.itemId]);
                              const preview =
                                item.kind === "tool-call" ? (item.inputPreview ?? "") : (item.outputPreview ?? "");
                              const oneLine = preview.replace(/\s+/g, " ").slice(0, 120);
                              return (
                                <div key={item.itemId} className={`bench-trace-tool kind-${item.kind}`}>
                                  <button
                                    type="button"
                                    className="bench-trace-tool-btn"
                                    aria-expanded={expanded}
                                    onClick={() => toggleTraceItem(item.itemId)}
                                  >
                                    {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                    <span className="bench-tool-kind">
                                      {item.kind === "tool-call" ? item.tool : `result · ${item.outcome ?? "ok"}`}
                                    </span>
                                    <code className="bench-tool-oneliner">{oneLine}</code>
                                  </button>
                                  {expanded && (
                                    <div className="bench-trace-tool-body">
                                      <pre>{preview}</pre>
                                      {item.truncated && <span className="bench-trunc-note">{t.truncatedNote}</span>}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}

                    {tab === "timing" && (
                      <div className="bench-timing-pane">
                        {detail.timing.activities.length === 0 ? (
                          <p className="bench-drawer-state">{t.noTiming}</p>
                        ) : (
                          (() => {
                            const maxEnd = Math.max(
                              1,
                              ...detail.timing.activities.map((a) => a.startOffsetMs + a.durationMs),
                            );
                            return (
                              <div className="bench-waterfall">
                                {detail.timing.activities.map((act) => {
                                  const leftPct = Math.min(99, (act.startOffsetMs / maxEnd) * 100);
                                  const widthPct = Math.max(1, (act.durationMs / maxEnd) * 100);
                                  const isErr = act.outcome !== "completed";
                                  return (
                                    <div className="bench-wf-row" key={act.activityId}>
                                      <div className="bench-wf-label">
                                        <code>{act.label}</code>
                                        <span>{act.phase}</span>
                                      </div>
                                      <div className="bench-wf-track">
                                        <div
                                          className={`bench-wf-bar ${isErr ? "is-bad" : ""}`}
                                          style={{
                                            left: `${leftPct}%`,
                                            width: `${Math.min(100 - leftPct, widthPct)}%`,
                                          }}
                                        />
                                      </div>
                                      <code className="bench-wf-dur">{formatDuration(act.durationMs)}</code>
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })()
                        )}
                      </div>
                    )}

                    {tab === "diff" && (
                      <div className="bench-diff-pane">
                        {detail.diff.files.length === 0 ? (
                          <p className="bench-drawer-state">{t.noDiff}</p>
                        ) : (
                          <>
                            <div className="bench-diff-files">
                              {detail.diff.files.map((file, idx) => (
                                <button
                                  type="button"
                                  key={`${file.windowId}-${file.changeId}`}
                                  className={`bench-diff-file-btn ${idx === selectedDiffIdx ? "active" : ""}`}
                                  onClick={() => setSelectedDiffIdx(idx)}
                                >
                                  <span className={`bench-diff-kind kind-${file.kind}`}>
                                    {file.kind === "created" ? "A" : file.kind === "deleted" ? "D" : "M"}
                                  </span>
                                  <code className="bench-diff-path">{file.path}</code>
                                  <span className="bench-diff-win">{file.windowId}</span>
                                </button>
                              ))}
                            </div>
                            {activeDiffFile && (
                              <div className="bench-diff-viewer">
                                <div className="bench-diff-viewer-head">
                                  <code>{activeDiffFile.path}</code>
                                  <span>
                                    {activeDiffFile.windowId} ·{" "}
                                    {activeDiffFile.byteLength !== null ? `${activeDiffFile.byteLength} B` : "—"}
                                  </span>
                                </div>
                                {activeDiffFile.hunks ? (
                                  <div className="bench-diff-hunks">
                                    {activeDiffFile.hunks.split("\n").map((line, i) => {
                                      const cls =
                                        line.startsWith("+++") || line.startsWith("---")
                                          ? "is-meta"
                                          : line.startsWith("@@")
                                            ? "is-hunk"
                                            : line.startsWith("+")
                                              ? "is-add"
                                              : line.startsWith("-")
                                                ? "is-del"
                                                : "";
                                      return (
                                        <div key={i} className={`bench-diff-line ${cls}`}>
                                          {line || " "}
                                        </div>
                                      );
                                    })}
                                    {activeDiffFile.hunksTruncated && (
                                      <div className="bench-trunc-note">{t.truncatedNote}</div>
                                    )}
                                  </div>
                                ) : (
                                  <p className="bench-drawer-state">
                                    {t.elidedNote} ({activeDiffFile.elidedReason ?? "unavailable"})
                                  </p>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
