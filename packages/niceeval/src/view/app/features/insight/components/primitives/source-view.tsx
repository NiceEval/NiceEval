import { useState, type ReactElement, type ReactNode } from "react";
import type { LineTone, SourceFile, SourceLine } from "../../attempt/model/sources.ts";
import { cx } from "./shared.ts";

const TS_HL_RE =
  /(\/\/[^\n]*)|(\/\*[^]*?\*\/)|(`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(import|from|export|default|const|let|var|async|await|function|return|if|else|for|of|in|new|class|extends|typeof|void|true|false|null|undefined)\b|\b(\d[\d_.]*)\b|([A-Za-z_$][\w$]*)(?=\s*\()/g;

function sourceTokenClass(match: RegExpExecArray): string {
  if (match[1] || match[2]) return "tok-comment";
  if (match[3]) return "tok-str";
  if (match[4]) return "tok-kw";
  if (match[5]) return "tok-num";
  return "tok-fn";
}

function highlightTs(line: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let index = 0;
  let match: RegExpExecArray | null;
  TS_HL_RE.lastIndex = 0;
  while ((match = TS_HL_RE.exec(line))) {
    if (match.index > last) out.push(line.slice(last, match.index));
    out.push(
      <span key={index++} className={sourceTokenClass(match)}>
        {match[0]}
      </span>,
    );
    last = match.index + match[0].length;
    if (match[0].length === 0) TS_HL_RE.lastIndex++;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

const MARK_ICONS: Record<LineTone, ReactElement> = {
  send: <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z" />,
  passed: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  "gate-fail": (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m15 9-6 6" />
      <path d="m9 9 6 6" />
    </>
  ),
  "soft-fail": (
    <>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" x2="12" y1="8" y2="12" />
      <line x1="12" x2="12.01" y1="16" y2="16" />
    </>
  ),
  unavailable: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </>
  ),
};

const MARK_LABELS: Record<LineTone, string> = {
  send: "send",
  passed: "passed",
  "gate-fail": "failed",
  "soft-fail": "mismatched",
  unavailable: "unavailable",
};

function sourceLineId(sourceItemId: string, line: number): string {
  return `source-${sourceItemId}-${line}`;
}

/** Opens and scrolls to one line of a displayed source file. */
export function revealSourceLine(sourceItemId: string, line: number): void {
  const target = document.getElementById(sourceLineId(sourceItemId, line));
  if (target === null) return;
  if (target instanceof HTMLDetailsElement) target.open = true;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  (target.querySelector<HTMLElement>("summary") ?? target).focus({ preventScroll: true });
}

/** A line with a recorded state replaces its number with that state's mark. */
function Gutter({ line }: { readonly line: SourceLine }): ReactElement {
  if (line.tone === undefined) return <span className="niceeval-source-gutter">{line.number}</span>;
  return (
    <span
      className="niceeval-source-gutter niceeval-source-gutter-mark"
      role="img"
      aria-label={MARK_LABELS[line.tone]}
      title={`${line.number} · ${MARK_LABELS[line.tone]}`}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {MARK_ICONS[line.tone]}
      </svg>
    </span>
  );
}

export function SourceView({
  files,
  renderDetail,
  renderOmitted,
}: {
  readonly files: readonly SourceFile[];
  /** `opened` stays true after the first expansion, so requests can wait for it. */
  readonly renderDetail: (line: SourceLine, opened: boolean) => ReactNode;
  readonly renderOmitted: (file: SourceFile) => ReactNode;
}): ReactElement {
  return (
    <div className="niceeval-report niceeval-source-view">
      {files.map((file) => (
        <div key={file.sourceItemId} className="niceeval-source-block">
          <div className="niceeval-source-block-path">{file.path}</div>
          {file.lines === undefined ? (
            renderOmitted(file)
          ) : (
            <div className="niceeval-source-lines">
              {file.lines.map((line) => (
                <Line key={line.number} file={file} line={line} renderDetail={renderDetail} />
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function Line({
  file,
  line,
  renderDetail,
}: {
  readonly file: SourceFile;
  readonly line: SourceLine;
  readonly renderDetail: (line: SourceLine, opened: boolean) => ReactNode;
}): ReactElement {
  const [opened, setOpened] = useState(false);
  const id = sourceLineId(file.sourceItemId, line.number);
  const className = cx(
    "niceeval-source-line",
    line.tone !== undefined && `niceeval-source-line--${line.tone}`,
    line.turnIds.length > 0 && "niceeval-source-line--send",
  );
  const summary = (
    <span className="niceeval-source-line-summary">
      <Gutter line={line} />
      <span className="niceeval-source-code">{highlightTs(line.text)}</span>
      <span className="niceeval-source-meta">
        {line.score === undefined ? null : (
          <span className="niceeval-source-pill">{`${line.score} ${line.score === 1 ? "pt" : "pts"}`}</span>
        )}
      </span>
    </span>
  );
  if (line.assertions.length === 0 && line.turnIds.length === 0)
    return (
      <div id={id} className={className}>
        {summary}
      </div>
    );
  return (
    <details
      id={id}
      className={className}
      onToggle={(event) => {
        if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true);
      }}
    >
      <summary>{summary}</summary>
      <div className="niceeval-source-line-detail">{renderDetail(line, opened)}</div>
    </details>
  );
}
