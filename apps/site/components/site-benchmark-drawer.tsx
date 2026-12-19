"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Check, ChevronDown, ChevronRight, Clipboard, FileDiff, Layers, Minus, Terminal, Timer, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  formatCost,
  formatDuration,
  formatScore,
  formatTokenBreakdown,
  formatTokens,
  type AttemptAssertion,
  type AttemptDetail,
  type AttemptTraceItem,
  type BenchmarkCell,
  type EvalCatalogEntry,
  pickLocalized,
} from "../lib/benchmarks";
import type { BenchmarkDictionary, Locale } from "../lib/content";

type DrawerTab = "assertions" | "trace" | "timing" | "diff";

const detailCache = new Map<string, AttemptDetail>();

function getAssertionSeverity(a: AttemptAssertion): number {
  if (a.gate === "failed") return 0;
  if (a.result !== "matched") return 1;
  if (a.points !== null && a.points > 0 && a.earned === 0) return 2;
  if (a.points !== null && a.earned !== null && a.earned < a.points) return 3;
  return 4;
}

function isAssertionIssue(a: AttemptAssertion): boolean {
  return getAssertionSeverity(a) < 4;
}

function parseCommandPreview(raw: string | undefined): { cmd: string; isShell: boolean } {
  if (!raw) return { cmd: "", isShell: false };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.command === "string") {
      const stripped = parsed.command.replace(/^\/bin\/(?:ba)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/, "$2").trim();
      return { cmd: stripped || parsed.command, isShell: true };
    }
    return { cmd: JSON.stringify(parsed, null, 2), isShell: false };
  } catch {
    return { cmd: raw, isShell: false };
  }
}

function parseToolOutput(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.output === "string") return parsed.output;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

type MergedTraceEntry =
  | { kind: "message"; item: AttemptTraceItem }
  | {
      kind: "tool-pair";
      id: string;
      tool: string;
      command: string;
      isShell: boolean;
      output: string | null;
      outcome: string;
      truncated: boolean;
    };

function mergeTraceItems(items: AttemptTraceItem[]): MergedTraceEntry[] {
  const result: MergedTraceEntry[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const curr = items[i];
    if (curr.kind === "message") {
      result.push({ kind: "message", item: curr });
      continue;
    }
    if (curr.kind === "tool-call") {
      const next = items[i + 1];
      const hasResult = next && next.kind === "tool-result";
      const parsedCmd = parseCommandPreview(curr.inputPreview);
      const output = hasResult ? parseToolOutput(next.outputPreview) : null;
      result.push({
        kind: "tool-pair",
        id: curr.itemId,
        tool: curr.tool ?? "tool",
        command: parsedCmd.cmd,
        isShell: parsedCmd.isShell,
        output,
        outcome: hasResult ? (next.outcome ?? "completed") : "pending",
        truncated: curr.truncated || Boolean(hasResult && next.truncated),
      });
      if (hasResult) i += 1;
      continue;
    }
    if (curr.kind === "tool-result") {
      result.push({
        kind: "tool-pair",
        id: curr.itemId,
        tool: "tool-result",
        command: "",
        isShell: false,
        output: parseToolOutput(curr.outputPreview),
        outcome: curr.outcome ?? "completed",
        truncated: curr.truncated,
      });
    }
  }
  return result;
}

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
  const [expandedAssertionIds, setExpandedAssertionIds] = useState<Record<string, boolean>>({});
  const [copiedCli, setCopiedCli] = useState(false);

  useEffect(() => {
    setTab("assertions");
    setOnlyIssues(false);
    setSelectedDiffIdx(0);
    setExpandedTraceIds({});
    setExpandedAssertionIds({});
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

  const { issueCount, groupedAssertions, compactPassedByDefault } = useMemo(() => {
    if (!detail)
      return {
        issueCount: 0,
        groupedAssertions: [] as Array<[string, AttemptAssertion[]]>,
        compactPassedByDefault: false,
      };

    const issues = detail.assertions.filter(isAssertionIssue);
    const filtered = onlyIssues ? issues : detail.assertions;
    const compact = detail.assertions.length > 12;

    // Sort issues to the top within each group, and sort groups that contain issues first.
    const groups = new Map<string, AttemptAssertion[]>();
    for (const a of filtered) {
      const key = a.groupPath.length > 0 ? a.groupPath.join(" / ") : "";
      const list = groups.get(key) ?? [];
      list.push(a);
      groups.set(key, list);
    }

    const sortedGroups = [...groups.entries()]
      .map(
        ([group, items]) =>
          [group, [...items].sort((a, b) => getAssertionSeverity(a) - getAssertionSeverity(b))] as [
            string,
            AttemptAssertion[],
          ],
      )
      .sort((a, b) => {
        const aMin = Math.min(...a[1].map(getAssertionSeverity));
        const bMin = Math.min(...b[1].map(getAssertionSeverity));
        return aMin - bMin;
      });

    return { issueCount: issues.length, groupedAssertions: sortedGroups, compactPassedByDefault: compact };
  }, [detail, onlyIssues]);

  const mergedTrace = useMemo(() => (detail ? mergeTraceItems(detail.trace.items) : []), [detail]);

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

  const toggleAssertionItem = (id: string) => {
    setExpandedAssertionIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const totalTokens =
    cell && (cell.inputTokens !== null || cell.outputTokens !== null)
      ? (cell.inputTokens ?? 0) + (cell.outputTokens ?? 0)
      : null;

  const activeDiffFile = detail?.diff.files[selectedDiffIdx] ?? null;
  const isScoreZeroedOrErr = Boolean(cell && (cell.zeroedByGate || cell.verdict === "errored"));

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
                  <X size={16} />
                </Dialog.Close>
              </div>

              <div className="bench-drawer-metrics">
                <div className="bench-drawer-metric">
                  <span>Score</span>
                  <strong className={isScoreZeroedOrErr ? "is-bad" : ""}>
                    {cell.scoreEarned !== null && cell.scoreMax !== null
                      ? `${formatScore(cell.scoreEarned)}/${formatScore(cell.scoreMax)}`
                      : "—"}
                  </strong>
                  {cell.zeroedByGate && cell.rawScoreEarned !== null && (
                    <em title={t.rawScoreNote}>(raw {formatScore(cell.rawScoreEarned)})</em>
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
                <div
                  className="bench-drawer-metric"
                  title={formatTokenBreakdown(
                    {
                      input: cell.inputTokens,
                      uncachedInput: cell.uncachedInputTokens,
                      cacheRead: cell.cacheReadTokens,
                      cacheWrite: cell.cacheWriteTokens,
                      output: cell.outputTokens,
                    },
                    locale,
                  )}
                >
                  <span>Tokens</span>
                  <strong>{formatTokens(totalTokens)}</strong>
                </div>
                {cell.locator && (
                  <button type="button" className="bench-cli-copy" onClick={copyCliCommand} title={t.copyCli}>
                    {copiedCli ? <Check size={13} /> : <Clipboard size={13} />}
                    <code>{copiedCli ? t.copiedCli : `niceeval show ${cell.locator}`}</code>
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
                  <Layers size={13} />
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
                  <Terminal size={13} />
                  <span>{t.tabTrace}</span>
                  <em>{detail ? mergedTrace.length : cell.turnCount}</em>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "timing"}
                  className={tab === "timing" ? "active" : ""}
                  onClick={() => setTab("timing")}
                >
                  <Timer size={13} />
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
                  <FileDiff size={13} />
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
                              {t.onlyIssues} ({issueCount})
                            </button>
                          </div>
                        </div>

                        {groupedAssertions.length === 0 ? (
                          <p className="bench-drawer-state">{t.noAssertions}</p>
                        ) : (
                          groupedAssertions.map(([group, items]) => (
                            <div className="bench-assertion-group" key={group || "__root"}>
                              {group && <h4 className="bench-group-title">{group}</h4>}
                              <div className="bench-assertion-table">
                                {items.map((a) => {
                                  const severity = getAssertionSeverity(a);
                                  const isGateFail = a.gate === "failed";
                                  const isBad = severity <= 2;
                                  const isPartial = severity === 3;
                                  const hasNote = Boolean(a.rationale || a.reason || a.citations.length > 0);
                                  const defaultExpanded = isBad || isPartial || !compactPassedByDefault;
                                  const isExpanded =
                                    a.entryId in expandedAssertionIds
                                      ? expandedAssertionIds[a.entryId]
                                      : defaultExpanded;

                                  return (
                                    <div
                                      className={`bench-check-row ${isBad ? "is-bad" : isPartial ? "is-warn" : "is-pass"}`}
                                      key={a.entryId}
                                    >
                                      <div
                                        className={`bench-check-head ${hasNote && compactPassedByDefault && !isBad && !isPartial ? "is-clickable" : ""}`}
                                        onClick={() => {
                                          if (hasNote && compactPassedByDefault && !isBad && !isPartial) {
                                            toggleAssertionItem(a.entryId);
                                          }
                                        }}
                                      >
                                        <span className="bench-check-icon" aria-hidden="true">
                                          {isBad ? (
                                            <X size={13} />
                                          ) : isPartial ? (
                                            <Minus size={13} />
                                          ) : (
                                            <Check size={13} />
                                          )}
                                        </span>
                                        <span className="bench-check-label">{a.label}</span>
                                        {isGateFail && <span className="bench-badge bad">{t.gateFailedBadge}</span>}
                                        {(a.gate === "passed" || a.gate === "satisfied") && (
                                          <span className="bench-check-gate-tag">{t.gatePassedBadge}</span>
                                        )}
                                        <span className="bench-check-val">
                                          {a.points !== null && a.earned !== null ? (
                                            <code>
                                              {formatScore(a.earned)}/{formatScore(a.points)}
                                            </code>
                                          ) : (
                                            <code>{a.result === "matched" ? "pass" : a.result}</code>
                                          )}
                                        </span>
                                      </div>

                                      {hasNote && isExpanded && (
                                        <div className="bench-check-note">
                                          {a.reason && <div className="bench-check-reason">{a.reason}</div>}
                                          {a.rationale && <p className="bench-check-rationale">{a.rationale}</p>}
                                          {a.citations.length > 0 && (
                                            <div className="bench-citations">
                                              {a.citations.map((c, idx) => (
                                                <code key={idx}>{c}</code>
                                              ))}
                                            </div>
                                          )}
                                        </div>
                                      )}
                                    </div>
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
                          <span>{mergedTrace.length} steps</span>
                          {detail.trace.otlpEventCount > 0 && (
                            <span>
                              {detail.trace.otlpEventCount.toLocaleString()} {t.otlpEvents}
                            </span>
                          )}
                        </div>
                        {mergedTrace.length === 0 ? (
                          <p className="bench-drawer-state">{t.noTrace}</p>
                        ) : (
                          <div className="bench-trace-list">
                            {mergedTrace.map((entry) => {
                              if (entry.kind === "message") {
                                const isAssistant = entry.item.role === "assistant";
                                return (
                                  <div
                                    key={entry.item.itemId}
                                    className={`bench-trace-msg ${isAssistant ? "is-assistant" : "is-user"}`}
                                  >
                                    <div className="bench-trace-msg-head">
                                      <span>{entry.item.role}</span>
                                      <span>#{entry.item.sequence}</span>
                                    </div>
                                    <pre className="bench-trace-text">{entry.item.text}</pre>
                                    {entry.item.truncated && (
                                      <span className="bench-trunc-note">{t.truncatedNote}</span>
                                    )}
                                  </div>
                                );
                              }

                              const expanded = Boolean(expandedTraceIds[entry.id]);
                              const oneLine = (entry.command || entry.output || "").replace(/\s+/g, " ").slice(0, 110);
                              return (
                                <div key={entry.id} className="bench-trace-tool">
                                  <button
                                    type="button"
                                    className="bench-trace-tool-btn"
                                    aria-expanded={expanded}
                                    onClick={() => toggleTraceItem(entry.id)}
                                  >
                                    {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                    <span className="bench-tool-kind">{entry.isShell ? "$" : entry.tool}</span>
                                    <code className="bench-tool-oneliner">{oneLine}</code>
                                  </button>
                                  {expanded && (
                                    <div className="bench-trace-tool-body">
                                      {entry.command && (
                                        <pre className="bench-tool-cmd">
                                          {entry.isShell ? `$ ${entry.command}` : entry.command}
                                        </pre>
                                      )}
                                      {entry.output && <pre className="bench-tool-out">{entry.output}</pre>}
                                      {entry.truncated && <span className="bench-trunc-note">{t.truncatedNote}</span>}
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
                            const visible = detail.timing.activities.filter((a) => a.durationMs > 0);
                            const maxEnd = Math.max(1, ...visible.map((a) => a.startOffsetMs + a.durationMs));
                            return (
                              <div className="bench-waterfall">
                                {visible.map((act) => {
                                  const leftPct = Math.min(99, (act.startOffsetMs / maxEnd) * 100);
                                  const widthPct = Math.max(1, (act.durationMs / maxEnd) * 100);
                                  const isErr = act.outcome !== "completed";
                                  const isChild = act.parentActivityId !== null;
                                  return (
                                    <div className="bench-wf-row" key={act.activityId}>
                                      <div className={`bench-wf-label ${isChild ? "is-child" : ""}`}>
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
