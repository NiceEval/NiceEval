export const locales = ["en", "zh"] as const;
export type Locale = (typeof locales)[number];
export const defaultLocale: Locale = "en";
export const siteOrigin = "https://niceeval.com";

export function hasLocale(locale: string): locale is Locale {
  return (locales as readonly string[]).includes(locale);
}

export function otherLocale(locale: Locale): Locale {
  return locale === "en" ? "zh" : "en";
}

// 拼正式语言路径:英文使用根路径,中文保留 /zh 前缀。
export function withLocale(locale: Locale, path = "") {
  if (locale === "en") return path ? `/${path}` : "/";
  return path ? `/${locale}/${path}` : `/${locale}`;
}

export function absoluteUrl(path: string) {
  return path === "/" ? siteOrigin : `${siteOrigin}${path}`;
}

export const githubUrl = "https://github.com/NiceEval/NiceEval";
export const blogSegment = "blog";

// 文档站按语言分入口:en 是默认语言走根路径,zh 走 /zh 前缀。
export const docsUrl: Record<Locale, string> = {
  en: "https://niceeval.com/docs/quickstart",
  zh: "https://niceeval.com/docs/zh/tutorials/quickstart",
};

export const initPrompt = "READ https://niceeval.com/INIT.md and install niceeval for this repo.";

// Hero 的两套终端动画本身不做 i18n:屏幕里回放的是真实终端会话,CLI 打出来什么字面量
// 就写什么(见 site-home-terminal.tsx / site-home-agent-terminal.tsx)。这里只留窗口外面的
// 无障碍文案——它们描述的是网页控件,不是终端内容。

export const copy = {
  en: {
    // 页面级 <title>:每页独特、带功能描述,避免整站共用 "NiceEval" 被判重复内容。
    titleHome: "NiceEval: Agent-Native Evaluation Framework",
    titleBlog: "Agent Eval Blog",
    titleBenchmark: "NiceEval-Eval Benchmark",
    meta: "NiceEval is a framework-agnostic agent eval tool, giving you a complete closed loop for building evals for your agents or coding agents.",
    navStart: "Start",
    benchmark: "Evals",
    blog: "Blog",
    docs: "Docs",
    languageLabel: "Switch language",
    modes: {
      humans: {
        label: "For humans",
        cta: "Docs",
        caption: "Read the docs and build evals for your agent in 10 minutes.",
      },
      agents: {
        label: "For agents",
        command: initPrompt,
        caption: "Paste this prompt into your coding agent so it installs and wires up NiceEval on its own.",
      },
    },
    heroTitle: "Evals built for agents.",
    audienceLabel: "Audience",
    copyCommand: "Copy command",
    copied: "copied",
    copyFailed: "Couldn't copy. Select the command and copy it manually.",
    github: "GitHub",
    visualLabel: "NiceEval terminal demo: run an experiment, then compare two models",
    visualLabelAgents: "Terminal demo: Claude Code installs NiceEval, runs the evals, and fixes the failure",
    replay: "Replay animation",
    runStatusPassed: "passed",
    workflowLabel: "NiceEval workflow",
    steps: [
      ["Connect", "Connect your own agent, Claude Code, or Codex through an adapter and OpenTelemetry."],
      ["Define", "Write evals and experiments the way you'd write unit tests."],
      ["Evaluate", "Run evals in parallel, then read the results in your terminal or browser."],
    ],
    setupEyebrow: "Eval examples",
    setupTitle: "eval chats, tool calls, and coding agents",
    setupCaption:
      "Each card shows a defineEval file. Configure an experiment with an agent, a Judge provider where used, and the required image or sandbox before running. Click highlighted lines for replies and assertion notes.",
    timingLabel: "Timing trace",
    loopEyebrow: "Agents are users too",
    loopTitle: "turn evals into a loop",
    loopCaption:
      "The NiceEval CLI treats coding agents as users too. Build evals, run them, read the failures, and improve your agent. Every step works over bash, and every failure comes with a locator the agent can follow.",
    loopTerminalLabel: "terminal",
    loopPause: "Pause playback",
    loopPlay: "Resume playback",
    // 环上四段弧线箭头:[标题, 对应的 CLI 命令]。标题一个词,命令用缩略形态,
    // 两者都必须极短——写在弧带内部,长了会撑出弧带。重跑不单列:环回到 eval 就是重跑。
    loopSteps: [
      ["eval", "exp local"],
      ["triage", "show @…"],
      ["evidence", "--execution"],
      ["refine", "claude"],
    ],
    blogPage: {
      meta: "The NiceEval team's product and engineering blog. How to build evals for your agent with NiceEval.",
      eyebrow: "NiceEval Blog",
      title: "Blog",
      intro: "The NiceEval team's product and engineering blog.",
      latest: "Latest article",
      read: "Read article",
      back: "Back to blog",
      minutes: "min read",
      diagramSource: "Diagram source",
      diagramFailed: "Couldn't render the diagram. Its source is available below.",
      empty: "No articles yet — the first posts are in progress.",
    },
    benchmarkPage: {
      meta: "Public benchmark evaluating how coding agents install NiceEval into real open-source repos and operate the full eval workflow.",
      eyebrow: "NiceEval-Eval",
      title: "NiceEval-Eval",
      intent:
        "We evaluate how coding agents install NiceEval into real open-source repositories and operate the full eval workflow using only the shipped CLI, types, INIT.md, and bundled docs. These results guide NiceEval's own agent DX rather than rank models.",
      snapshotPrefix: "Snapshot",
      candidateLabel: "Candidate",
      updatedLabel: "Updated",
      suiteHarness: "Harness",
      suiteInstall: "Install",
      suiteHarnessDesc: "23 workflow, triage, authoring, and trace tasks in a prepared project",
      suiteInstallDesc: "4 real open-source repos wired from scratch via INIT.md",
      scoreModeLabel: "Scoring view",
      scoreModeGated: "Gate-adjusted",
      scoreModeRaw: "With raw score",
      colAgent: "Agent & Model",
      colScore: "Score",
      colCoverage: "Coverage",
      colTokens: "Tokens (mean)",
      colCost: "Cost (mean)",
      colDuration: "Time (mean)",
      totalSuffix: "total",
      gateZeroed: "gate-zeroed",
      domainsTitle: "Capability breakdown",
      domainsAll: "All domains",
      installHostsTitle: "Target repositories",
      scatterTitle: "Cost vs. score per eval",
      scatterHint: "Click any point to inspect assertions, Judge rationale, trace, and diff.",
      scatterX: "Cost (USD)",
      scatterY: "Score (%)",
      matrixTitle: "Task matrix",
      filterAll: "All",
      filterIssues: "Gate-zeroed & issues",
      filterPerfect: "Full score",
      searchPlaceholder: "Filter evals or task descriptions...",
      colTask: "Eval",
      colAssertions: "Assertions",
      colUsage: "Cost / Time",
      colEvidence: "Evidence",
      inspectBtn: "Inspect",
      emptyFilter: "No evals match the current filter.",
      methodologyTitle: "Methodology & data pipeline",
      methodologyPoints: [
        "Every attempt runs inside an isolated Instabox minimal sandbox (Node 24) with its own fresh workspace and real tool execution.",
        "Scoring separates hard gates from rubric points: a failed gate zeroes the effective score while preserving the raw rubric total for transparent diagnostics.",
        "This page is statically prerendered from closed JSON snapshots exported via niceeval/inspection/host. Individual attempt evidence is fetched on demand as static JSON with zero runtime database.",
      ],
      drawer: {
        loading: "Loading attempt evidence...",
        loadFailed: "Could not load attempt evidence JSON.",
        close: "Close evidence inspector",
        tabAssertions: "Assertions & Judge",
        tabTrace: "Trace",
        tabTiming: "Timing",
        tabDiff: "Diff",
        onlyIssues: "Only failed / partial",
        allItems: "All assertions",
        gateFailedBadge: "GATE FAILED",
        gatePassedBadge: "GATE",
        rationaleLabel: "Judge rationale",
        citationsLabel: "Citations",
        noAssertions: "No assertions recorded for this attempt.",
        noTrace: "No conversation trace recorded for this attempt.",
        noTiming: "No timing waterfall activities recorded.",
        noDiff: "No workspace file changes in this attempt.",
        otlpEvents: "OTLP trace events",
        truncatedNote: "Truncated for static preview",
        elidedNote: "Diff omitted",
        copyCli: "Copy show command",
        copiedCli: "Copied",
        diagnosticsTitle: "Execution diagnostics",
        rawScoreNote: "Raw rubric score before gate zeroing",
      },
    },
  },
  zh: {
    titleHome: "NiceEval：Agent-Native 评估框架",
    titleBlog: "Agent 评测博客",
    titleBenchmark: "NiceEval-Eval 评测基准",
    meta: "NiceEval 是框架无关的 Agent 评估工具，为你的 Agent 或 Coding Agent 构建评估提供完整的闭环。",
    navStart: "开始",
    benchmark: "评测",
    blog: "博客",
    docs: "文档",
    languageLabel: "切换语言",
    modes: {
      humans: {
        label: "给人类",
        cta: "文档",
        caption: "阅读文档，在 10 分钟内为你的 Agent 构建评估",
      },
      agents: {
        label: "给 Agent",
        command: initPrompt,
        caption: "把这段 prompt 粘贴给你的 Codex 或 Claude Code，让它自己装好 NiceEval",
      },
    },
    heroTitle: "更适合 Agent 的评估。",
    audienceLabel: "受众",
    copyCommand: "复制命令",
    copied: "已复制",
    copyFailed: "复制失败，请选中命令后手动复制。",
    github: "GitHub",
    visualLabel: "NiceEval 终端演示：跑一次实验，再对照两个模型",
    visualLabelAgents: "终端演示：Claude Code 装上 NiceEval、跑完评估、修掉失败项",
    replay: "重放动画",
    runStatusPassed: "通过",
    workflowLabel: "NiceEval 工作流",
    steps: [
      ["接入", "通过 Adapter 与 OpenTelemetry，接入你的 Agent、Claude Code 或 Codex"],
      ["定义", "像写单元测试一样写评估与实验"],
      ["评估", "并行运行评估，在终端或浏览器里查看结果"],
    ],
    setupEyebrow: "Eval 示例",
    setupTitle: "Eval 对话、工具调用与 Coding Agent",
    setupCaption:
      "每张卡展示一个 defineEval 文件。运行前需配置 Experiment 与 Agent，按示例准备 Judge provider、图片或沙箱。点击高亮行，展开回复和断言说明。",
    timingLabel: "耗时追踪",
    loopEyebrow: "Agent 也是用户",
    loopTitle: "把评估变成循环",
    loopCaption:
      "NiceEval 的 CLI 把 coding agent 也当成用户。构建评估、运行评估、读失败、改进 Agent，每一步都能在 bash 里完成，每个失败都带着 agent 能继续追查的 locator。",
    loopTerminalLabel: "终端",
    loopPause: "暂停演示",
    loopPlay: "继续演示",
    loopSteps: [
      ["评估", "exp local"],
      ["诊断", "show @…"],
      ["证据", "--execution"],
      ["优化", "claude"],
    ],
    blogPage: {
      meta: "NiceEval 团队的产品和工程博客。如何使用 NiceEval 为你的 Agent 构建评估",
      eyebrow: "NiceEval 博客",
      title: "博客",
      intro: "NiceEval 团队的产品和工程博客",
      latest: "最新文章",
      read: "阅读文章",
      back: "返回博客",
      minutes: "分钟阅读",
      diagramSource: "图表源码",
      diagramFailed: "图表未能显示，可查看下方源码。",
      empty: "还没有发布文章，第一批内容正在准备中。",
    },
    benchmarkPage: {
      meta: "公开评测基准：评估 Coding Agent 能否在真实开源仓库接入 NiceEval 并驾驭完整评估工作流。",
      eyebrow: "NiceEval-Eval",
      title: "NiceEval-Eval",
      intent:
        "我们评估 Coding Agent 能否仅依靠发布的 CLI、类型声明、INIT.md 与随包文档，在真实开源项目中完成 NiceEval 接入并驾驭完整评估工作流。结果用于衡量与改进 NiceEval 自身的 Agent DX，而非给模型排座次。",
      snapshotPrefix: "快照",
      candidateLabel: "被测版本",
      updatedLabel: "更新日期",
      suiteHarness: "Harness",
      suiteInstall: "Install",
      suiteHarnessDesc: "23 道工作流、分诊、编写与轨迹诊断题（已初始化项目）",
      suiteInstallDesc: "4 个真实开源仓库从零按 INIT.md 接入并跑通首条 Eval",
      scoreModeLabel: "计分视角",
      scoreModeGated: "含门禁正式分",
      scoreModeRaw: "同时显示原始分",
      colAgent: "Agent 与模型",
      colScore: "得分",
      colCoverage: "覆盖与状态",
      colTokens: "均耗 Token",
      colCost: "均耗成本",
      colDuration: "均耗时",
      totalSuffix: "总计",
      gateZeroed: "题触发门禁归零",
      domainsTitle: "能力域拆解",
      domainsAll: "全部能力域",
      installHostsTitle: "目标开源仓库",
      scatterTitle: "逐题成本 × 得分分布",
      scatterHint: "点击任意散点，按需加载该题的断言、Judge 评语、Trace 与 Diff。",
      scatterX: "单题成本 (USD)",
      scatterY: "得分率 (%)",
      matrixTitle: "逐题评测矩阵",
      filterAll: "全部",
      filterIssues: "门禁归零 / 异常",
      filterPerfect: "满分",
      searchPlaceholder: "搜索题名或任务描述...",
      colTask: "评测题",
      colAssertions: "断言与裁判",
      colUsage: "成本 / 耗时",
      colEvidence: "证据",
      inspectBtn: "下钻",
      emptyFilter: "当前筛选条件下没有匹配的题目。",
      methodologyTitle: "评测方法与数据链路",
      methodologyPoints: [
        "每条 Attempt 在独立的 Instabox minimal 沙箱（Node 24）中运行，拥有全新工作区与真实命令/服务执行。",
        "计分将硬门禁（Gate）与细粒度得分点分开：门禁失败会将该题正式分归零，同时保留原始得分便于诊断失分根因。",
        "本页经 niceeval/inspection/host 导出闭合快照并在构建期静态预渲染；单题证据由客户端交互岛按需拉取静态 JSON，零运行时数据库。",
      ],
      drawer: {
        loading: "正在按需加载该 Attempt 静态证据...",
        loadFailed: "无法加载该 Attempt 的静态证据 JSON。",
        close: "关闭证据抽屉",
        tabAssertions: "断言与 Judge",
        tabTrace: "执行轨迹",
        tabTiming: "耗时瀑布",
        tabDiff: "代码 Diff",
        onlyIssues: "仅看未满分 / 门禁失败",
        allItems: "全部断言",
        gateFailedBadge: "门禁失败",
        gatePassedBadge: "门禁",
        rationaleLabel: "Judge 评语",
        citationsLabel: "引用证据",
        noAssertions: "本次 Attempt 未记录断言条目。",
        noTrace: "本次 Attempt 未记录对话轨迹。",
        noTiming: "本次 Attempt 未记录耗时阶段活动。",
        noDiff: "本次 Attempt 未产生工作区文件改动。",
        otlpEvents: "条 OTLP 遥测事件",
        truncatedNote: "静态预览已做有界截断",
        elidedNote: "Diff 已省略",
        copyCli: "复制复现命令",
        copiedCli: "已复制",
        diagnosticsTitle: "执行诊断",
        rawScoreNote: "门禁归零前的原始得分",
      },
    },
  },
} as const;

export type Dictionary = (typeof copy)[Locale];
export type HeaderDictionary = Pick<
  Dictionary,
  "navStart" | "benchmark" | "blog" | "docs" | "github" | "languageLabel"
>;
export type BlogDictionary = HeaderDictionary & Pick<Dictionary, "blogPage">;
export type BenchmarkDictionary = HeaderDictionary & Pick<Dictionary, "benchmarkPage">;

export function getDictionary(locale: Locale) {
  return copy[hasLocale(locale) ? locale : defaultLocale];
}

export function getBlogDictionary(locale: Locale): BlogDictionary {
  const { navStart, benchmark, blog, docs, github, languageLabel, blogPage } = getDictionary(locale);
  return { navStart, benchmark, blog, docs, github, languageLabel, blogPage };
}

export function getBenchmarkDictionary(locale: Locale): BenchmarkDictionary {
  const { navStart, benchmark, blog, docs, github, languageLabel, benchmarkPage } = getDictionary(locale);
  return { navStart, benchmark, blog, docs, github, languageLabel, benchmarkPage };
}
