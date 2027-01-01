import { browserPresence } from "./presence";
import { LinkedDevices } from "./LinkedDevices";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import hljs from "highlight.js/lib/common";
import "katex/dist/katex.min.css";
import { describeAge, describeSchedule, describeWorkerTasks, formatGoalStatus, plainStatusText, selectedWorkerGoal, type WorkerGoal } from "./goal-presentation";
import { createBrowserUuid } from "./browser-uuid";
import { copyText } from "./copy-text";
import { assistantMessagePresentation, workerMentionDraft } from "./chat-provenance";
import { joinFilesystemPath, markdownBaseDir, parentFilesystemPath, resolveMarkdownRef } from "./filesystem-path";
import { explorerRequestSignature, explorerRootToLoad } from "./explorer-loading";
import { splitHighlightedLines } from "./highlight-lines";
import { selectedSourceText } from "./code-selection";
import { mergeAssistantConversation, mergeAssistantHistoryPage } from "./assistant-chat-stream";
import { ASSISTANT_COMMAND_SUGGESTIONS, filterCommandSuggestions, type CommandSuggestion } from "./command-suggestions";
import { STYLES } from "./styles";
import { parseWorkerCommand, WORKER_COMMAND_SUGGESTIONS, WORKER_GOAL_HELP, type WorkerCommand } from "./worker-commands";
import {
  applyWorkerTailFollow,
  advanceWorkerScrollPreservation,
  nextWorkerHistoryAutoFill,
  releaseWorkerHistoryAutoFill,
  sameWorkerSubscriptionTarget,
  settleWorkerScrollPreservation,
  workerInputDisplayMode,
  workerViewportRevision,
  type WorkerHistoryAutoFillState,
  type WorkerScrollPreservation,
  type WorkerSubscriptionTarget,
} from "./worker-chat-policy";
import { workerStatus } from "./worker-status";
import {
  acknowledgeWorkerSubscription,
  addOptimisticWorkerMessage,
  applyWorkerSnapshot,
  beginWorkerHistory,
  beginWorkerSubscription,
  failWorkerHistory,
  receiveWorkerEvent,
  receiveWorkerState,
  receiveWorkerPending,
  reconcilePendingSends,
  removeOptimisticWorkerMessage,
  resetWorkerHistory,
  workerPendingKey,
  type PendingWorkerSend,
  type WorkerEventEnvelope,
  type WorkerSnapshot,
  type WorkerStateEnvelope,
  type WorkerStreamState,
  type WorkerTasks,
} from "./worker-chat-stream";

const QIYAN_LOGO = new URL("./favicon.png", import.meta.url).href;
const TOKEN = new URLSearchParams(location.search).get("token") ?? "";
const TOKEN_Q = TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : "";
// The token stays in this tab's URL on purpose. Scrubbing it with `replaceState` would be better
// hygiene -- it leaks through bookmarks, history and screenshots -- but the auth cookie is a
// SESSION cookie, so a scrubbed URL stops working the moment the browser restarts, and a bookmark
// of the UI becomes a 401. That is a change to how the owner signs in, not part of making previews
// safe. The referrer channel, which is the one a previewed document can actually read, is closed
// without it: `noreferrer` below, plus `Referrer-Policy: no-referrer` on this page from the server.
const IMG_EXT = /\.(png|jpe?g|gif|svg|webp|bmp|ico)$/i; // shown inline in the preview panel
const TAB_EXT = /\.(pdf|html?)$/i;                     // opened in a new tab as a streaming file
const MENTION = "#qyfile:"; // a fragment scheme: react-markdown never strips it and it never navigates
// A plain markdown-link href that points at a local file (relative or absolute, no URL scheme) — we
// route these through the preview too, or a bare path would navigate to the SPA fallback (chat page).
const isLocalHref = (h: string) => h.length > 0 && !/^[a-z][a-z0-9+.-]*:/i.test(h) && !h.startsWith("//") && !h.startsWith("#") && /[./]/.test(h);
const ASSIST = " assistant"; // log key for the QiYan tab (selected === null)
const ASSIST_STREAM = "assistant";
const PAGE = 20;             // messages fetched per page
const RENDER_CAP = 30;       // messages rendered initially per tab
// Hoisted out of the component: a fresh array identity on every render defeats react-markdown's
// own memoisation, so it re-parsed every message whenever anything re-rendered.
const REMARK_PLUGINS = [remarkGfm, remarkMath, remarkFilePaths];
// Chat only. In CommonMark a single newline is a SOFT break and renders as a space, so pasting
// several lines into the composer arrived as one run-on line -- the text was never damaged, it
// was stored intact and only collapsed at render. Chat is written like a message, not like
// markdown, so a newline there means a line break. A previewed .md file keeps CommonMark: its
// author really did write markdown, and hard-breaking it would misrepresent the document.
const REMARK_CHAT_PLUGINS = [...REMARK_PLUGINS, remarkBreaks];
const REHYPE_PLUGINS = [rehypeHighlight, rehypeKatex];

// Copies a message's source -- the markdown as written, not the rendered text, which drops link
// targets and code fences. Its own state, so the "copied" flash re-renders this button only.
const CopySource = memo(function CopySource({ body }: { body: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return undefined;
    const timer = setTimeout(() => setState("idle"), 1_500);
    return () => clearTimeout(timer);
  }, [state]);
  return <button type="button" className="msg-action" title="Copy the message source (markdown)"
    onClick={() => { void copyText(body).then((ok) => setState(ok ? "copied" : "failed")); }}>
    {state === "copied" ? "copied" : state === "failed" ? "copy failed" : "copy"}
  </button>;
});

// Rendering one message parses markdown, highlights code and typesets maths. Redoing that for
// every visible message whenever any unrelated state changes is what made typing in the
// composer stutter: the draft lives in App state, so each keystroke re-rendered the whole log.
// Memoised on the only two inputs that can change the output.
const MarkdownBody = memo(function MarkdownBody(
  { body, components, plugins = REMARK_PLUGINS }: { body: string; components: Record<string, unknown>; plugins?: typeof REMARK_PLUGINS },
) {
  return <Markdown remarkPlugins={plugins} rehypePlugins={REHYPE_PLUGINS} components={components}>{normalizeMath(body)}</Markdown>;
});
const REVEAL_STEP = 20;      // reveal step when scrolling into in-memory history
// Live messages retained per tab. The stream reducer bounds the worker snapshot already; this
// is the other half -- your sent echoes and live replies -- which was appended to forever, so
// a long conversation grew the array the shown-memo re-sorts on every single message.
// Generous, because anything trimmed here is durable server-side and returns on scroll-up.
const MAX_LIVE_LOG = 400;
// A composer draft is the one thing in this panel the user cannot get back if it is lost: it
// exists nowhere else. Kept per tab, and only cleared once the server has accepted it.
const draftKey = (tab: string) => `qiyan-draft:${tab}`;
// A pasted image has no name of its own; its type says which extension to give it.
const PASTED_IMAGE_EXT: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp",
  "image/svg+xml": "svg", "image/avif": "avif", "image/heic": "heic", "image/tiff": "tiff",
  "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico",
};
const readDraft = (tab: string): string => { try { return localStorage.getItem(draftKey(tab)) ?? ""; } catch { return ""; } };
const writeDraft = (tab: string, value: string): void => {
  try { if (value) localStorage.setItem(draftKey(tab), value); else localStorage.removeItem(draftKey(tab)); } catch { /* private mode, quota */ }
};
// Above this a numbered gutter costs more than it is worth: each line becomes its own row of
// elements, allocated synchronously while the modal opens.
const MAX_NUMBERED_LINES = 5_000;
const TOP_PX = 120, BOTTOM_PX = 80;

interface SessionOption { name: string; settable: boolean; requested: string | null; applied: string | null; maxModeValues?: string[] }
interface Session { nickname: string; mappingId: string; endpoint: string; provider: string; projectDir: string; lifecycleState: string; nativeStatus: string | null; activeTurnId: string | null; model: string | null; effort: string | null; options?: SessionOption[]; host: string; goal: WorkerGoal | null; }

// A fixed order, so the strip does not reshuffle between providers, and only the options the
// model actually declares.
const OPTION_ORDER = ["model", "effort", "context_len"] as const;
const OPTION_LABELS: Record<string, string> = { model: "model", effort: "effort", context_len: "context" };

function optionCells(session: Session): Array<{ name: string; label: string; value: string }> {
  // Not refreshed yet. "unknown" is a state, and is NOT the same claim as "this model has no
  // options" -- which is what rendering nothing would say.
  if (session.options === undefined) {
    return [
      { name: "model", label: "model", value: session.model ?? "not set" },
      { name: "effort", label: "effort", value: session.effort ?? "unknown" },
    ];
  }
  return OPTION_ORDER.flatMap((name) => {
    const option = session.options!.find((candidate) => candidate.name === name);
    if (!option?.settable) return [];
    // `applied` is what the last turn was SENT with; `requested` is recorded and not yet sent.
    // "not set" rather than "default": QiYan cannot read a provider's default, and printing one
    // would assert a value nobody can see.
    const value = option.applied ?? option.requested ?? "not set";
    const pending = option.requested !== null && option.requested !== option.applied;
    // A value that changes the BILLING tier says so. Cursor's `1m` context is max mode, and it
    // sat in this strip looking like a bigger number at the same price.
    const maxMode = (candidate: string) => (option.maxModeValues ?? []).includes(candidate);
    const mark = (candidate: string) => (maxMode(candidate) ? `${candidate} (max)` : candidate);
    return [{
      name, label: OPTION_LABELS[name] ?? name,
      value: pending ? `${mark(value)} → ${mark(option.requested!)}` : mark(value),
    }];
  });
}
interface Msg { optimistic?: boolean; id?: string; turnId?: string; body: string; completedAt?: number; terminalStatus?: string; role?: "you" | "assistant" | "worker" | "event"; at?: number; worker?: string; origin?: string; phase?: string; streaming?: boolean; }
type FileResult = { kind: "dir"; path: string; entries: Array<{ name: string; type: "dir" | "file" | "other" }> } | { kind: "file"; path: string; content: string; truncated: boolean; encoding: string } | { error: string };
interface GitStatus { branch: string; ahead: number; behind: number; staged: string[]; changes: string[]; untracked: string[] }
type Preview = { path?: string; session?: string | null; mappingId?: string } & (
  | { kind: "loading"; title: string }
  | { kind: "text"; title: string; text: string; truncated: boolean; lang?: string }
  | { kind: "image"; title: string; url: string }
  | { kind: "error"; title: string; error: string }
);

// Stream a text file into the panel (capped), instead of preloading it — matches Codex-Web-UI.
async function readTextStream(url: string, cap = 5_000_000): Promise<{ text: string; truncated: boolean }> {
  const r = await fetch(url, { credentials: "same-origin" });
  if (!r.ok) throw { error: (await r.text().catch(() => "")) || `HTTP ${r.status}` };
  const reader = r.body?.getReader();
  if (!reader) return { text: await r.text(), truncated: false };
  const decoder = new TextDecoder();
  let text = "", size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > cap) { text += decoder.decode(value.subarray(0, cap - size)); void reader.cancel(); return { text, truncated: true }; }
    size += value.length; text += decoder.decode(value, { stream: true });
  }
  return { text, truncated: false };
}

type TraceEntry = { atMs?: number; text: string };
// A turn's reasoning as the panel holds it: `null` while it is being fetched, the entries once
// they arrive, or the reason the read failed -- refused and empty must not look alike.
type TraceView = TraceEntry[] | { error: string } | null;

async function api<T>(path: string, opts?: RequestInit): Promise<T> {
  // Always carry the token (don't rely on the cookie, which can be stale) and tolerate non-JSON error
  // bodies like "unauthorized" so a 401 surfaces a readable message instead of a JSON parse crash.
  const url = TOKEN ? `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(TOKEN)}` : path;
  const r = await fetch(url, { credentials: "same-origin", ...opts });
  const text = await r.text();
  let body: unknown = {};
  try { if (text) body = JSON.parse(text); } catch { if (!r.ok) throw { error: text || r.statusText }; }
  if (!r.ok) throw body;
  return body as T;
}

// LLM output often uses \[..\] / \(..\) for math; remark-math only knows $..$. Convert them to
// $$..$$ / $..$, leaving fenced and inline code untouched.
function normalizeMath(src: string): string {
  return src.split(/(```[\s\S]*?```|`[^`]*`)/g).map((seg, i) => i % 2 === 1 ? seg
    : seg.replace(/\\\[([\s\S]*?)\\\]/g, (_m, x) => `$$${x}$$`).replace(/\\\(([\s\S]*?)\\\)/g, (_m, x) => `$${x}$`)).join("");
}

// Linkify file-path-like tokens in message text so they open a preview. Paths need a slash or a known
// extension; code/links are skipped. The "#qyfile:<encoded>" href is intercepted by the <a> renderer.
// Bounded quantifiers ({1,64} segments, {1,16} depth) keep this linear — an unbounded `+` here
// backtracks O(n²) on long unbroken tokens (base64/hashes) and can freeze the tab.
const PATH_RE = /((?:\.{0,2}\/)?(?:[A-Za-z0-9._-]{1,64}\/){1,16}[A-Za-z0-9._-]{1,64}(?:\.[A-Za-z0-9]{1,8})?|[A-Za-z0-9._-]{1,64}\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|txt|py|rs|go|c|h|cc|cpp|hpp|css|scss|html|yaml|yml|toml|ini|cfg|sh|sql|log|env|pdf|png|jpg|jpeg|gif|csv|zip|docx|xlsx))(:\d+(?::\d+)?)?/g;
const SKIP = new Set(["code", "inlineCode", "link", "linkReference", "image"]);
const MAX_LINKIFY = 20_000; // don't scan very long text nodes for paths (belt-and-suspenders vs ReDoS)
function remarkFilePaths() {
  const walk = (node: any) => {
    if (!node.children) return;
    const out: any[] = [];
    for (const child of node.children) {
      if (child.type === "text" && !SKIP.has(node.type) && child.value.length <= MAX_LINKIFY) {
        let last = 0; let m: RegExpExecArray | null; PATH_RE.lastIndex = 0;
        while ((m = PATH_RE.exec(child.value))) {
          if (m.index > last) out.push({ type: "text", value: child.value.slice(last, m.index) });
          out.push({ type: "link", url: MENTION + encodeURIComponent(m[0]), children: [{ type: "text", value: m[0] }] });
          last = m.index + m[0].length;
        }
        if (last === 0) { out.push(child); } else { if (last < child.value.length) out.push({ type: "text", value: child.value.slice(last) }); }
      } else { walk(child); out.push(child); }
    }
    node.children = out;
  };
  return (tree: any) => walk(tree);
}

// A code/text file preview: syntax-highlighted (highlight.js) when the extension maps to a known
// language, otherwise plain text. Same highlighter the chat's fenced code blocks use.
function CodeView({ text, title, lang: forced }: { text: string; title: string; lang?: string }) {
  const parts = title.split(".");
  const ext = parts.length > 1 ? parts.pop()!.toLowerCase() : "";
  const lang = forced && hljs.getLanguage(forced) ? forced : ext && hljs.getLanguage(ext) ? ext : "";
  // One row per source line, so a number stays beside its line even when that line wraps —
  // a gutter at a fixed offset drifts the moment anything soft-wraps. hljs escapes the source;
  // splitHighlightedLines keeps each fragment independently well-formed.
  // A lone CR is a line break to the HTML parser but not to the splitter, so a fragment would
  // render as two visual lines under one number -- progress-bar output in a log is the usual
  // source. Normalise before highlighting so the split and the render agree.
  const source = useMemo(() => text.replace(/\r\n?/gu, "\n"), [text]);
  const lines = useMemo(() => {
    const highlighted = lang ? hljs.highlight(source, { language: lang, ignoreIllegals: true }).value : escapeHtml(source);
    return splitHighlightedLines(highlighted);
  }, [source, lang]);
  const codeRef = useRef<HTMLElement | null>(null);
  // What the browser copies out of this grid is its own business, and a clipboard that lost the
  // indentation looks identical in the rendered view -- you only find out when you paste. So the
  // copied text is rebuilt from the code cells, which hold the source verbatim.
  const onCopy = useCallback((event: React.ClipboardEvent<HTMLElement>) => {
    const container = codeRef.current;
    const selection = window.getSelection();
    if (!container || !selection) return;
    const text = selectedSourceText(container, selection);
    if (text === undefined) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  }, []);
  // Numbering a huge file costs ~7 elements per line, built synchronously in the click that
  // opened it. Past this the gutter is not worth freezing the tab for, so fall back to the
  // single block, which is what this rendered before line numbers existed.
  if (lines.length > MAX_NUMBERED_LINES) {
    return (
      <pre className="code-view" onCopy={onCopy}>
        <code ref={codeRef} className="hljs" dangerouslySetInnerHTML={{ __html: lines.join("\n") }} />
      </pre>
    );
  }
  const width = `${String(lines.length).length}ch`;
  return (
    <pre className="code-view" onCopy={onCopy}>
      <code ref={codeRef} className="hljs code-lines" style={{ ["--gutter" as string]: width }}>
        {lines.map((line, index) => (
          <span className="code-line" key={index}>
            {/* aria-hidden and unselectable: a number copied into the middle of pasted code is
                worse than no gutter at all. */}
            <span className="code-gutter" aria-hidden="true">{index + 1}</span>
            <span className="code-text" dangerouslySetInnerHTML={{ __html: line }} />
          </span>
        ))}
      </code>
    </pre>
  );
}

// Only for the unhighlighted path: hljs escapes its own output, this one must not be double-escaped.
function escapeHtml(value: string): string {
  return value.replace(/[&<>]/gu, (character) => (character === "&" ? "&amp;" : character === "<" ? "&lt;" : "&gt;"));
}

const when = (m: Msg) => m.completedAt ?? m.at ?? 0;
// The worker's rows keep the order the timeline gave them. The
// panel's own cards (command output, errors) are slotted in by time without reordering those.
function interleaveByTime(rows: Msg[], cards: Msg[]): Msg[] {
  const merged: Msg[] = [];
  let card = 0;
  for (const row of rows) {
    while (card < cards.length && when(cards[card]!) < when(row)) merged.push(cards[card++]!);
    merged.push(row);
  }
  return card < cards.length ? [...merged, ...cards.slice(card)] : merged;
}

function TaskStatus({ tasks }: { tasks: WorkerTasks }) {
  const summary = <>
    <span className="tasks-spinner" aria-hidden="true" />
    <span className="tasks-label" aria-live="polite">{describeWorkerTasks(tasks)}</span>
  </>;
  const title = tasks.descriptions.join("\n");
  if (!tasks.subagents) return <div className="tasks-row" title={title}>{summary}</div>;
  const count = Math.min(tasks.subagents, 32);
  return <details className="agent-details">
    <summary className="tasks-row" title={title}>{summary}</summary>
    <ul>
      {Array.from({ length: count }, (_, i) => {
        const agent = tasks.agents?.[i];
        // Older providers can mix background commands and agents in descriptions.
        const label = agent?.description ?? (!tasks.agents && !tasks.background ? tasks.descriptions[i] : undefined);
        return <li key={i}>
          <span>{label || `Subagent ${i + 1}`}</span>
          <strong>{agent?.model || "Model not reported"}</strong>
        </li>;
      })}
      {tasks.subagents > count && <li>+{tasks.subagents - count} more</li>}
    </ul>
  </details>;
}

export function App() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [assistantSession, setAssistantSession] = useState<Session | null>(null);
  const [selected, setSelected] = useState<string | null>(null); // null = QiYan
  const [theme, setTheme] = useState<"dark" | "light">(() => (localStorage.getItem("qiyan-theme") as "dark" | "light") || "dark");
  const [log, setLog] = useState<Record<string, Msg[]>>({}); // your sent echoes + live replies, keyed by tab
  const [history, setHistory] = useState<Msg[]>([]); // QiYan's loaded conversation page(s), oldest→newest
  const historyRef = useRef<Msg[]>([]);            // the same run, readable by callbacks that hold no deps
  const [workerChat, setWorkerChat] = useState<WorkerStreamState | null>(null); // foreground worker only
  const [hasOlder, setHasOlder] = useState<Record<string, boolean>>({});
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [visible, setVisible] = useState(RENDER_CAP);
  const [stopping, setStopping] = useState(false);
  const composerTabRef = useRef<string>(ASSIST);
  const [live, setLive] = useState(false);
  const [text, setText] = useState(() => readDraft(ASSIST));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [srcMode, setSrcMode] = useState(false); // for markdown previews: rendered (false) vs raw source
  const [dirs, setDirs] = useState<Record<string, Array<{ name: string; type: string }> | { error: string }>>({}); // tree: entries by dir path ("" = root)
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [filesystemRoot, setFilesystemRoot] = useState("~");
  const [filesystemPath, setFilesystemPath] = useState("~");
  const [filesWidth, setFilesWidth] = useState<number>(() => Number(localStorage.getItem("qiyan-files-w")) || 300);
  // The message box's height in px, or 0 for its default two rows. Remembered per browser.
  const [composerHeight, setComposerHeight] = useState<number>(() => Number(localStorage.getItem("qiyan-composer-h")) || 0);
  // Collapsed until asked for. Listing a directory is a round trip to the worker's host -- over ssh
  // for a remote one -- and it was paid on every tab switch, for a panel most switches never look
  // at. Remembered per browser so opening it once does not mean re-opening it every visit.
  const [explorerOpen, setExplorerOpen] = useState<boolean>(() => localStorage.getItem("qiyan-explorer") === "1");
  const setExplorerOpenPersisted = (open: boolean) => {
    setExplorerOpen(open);
    localStorage.setItem("qiyan-explorer", open ? "1" : "0");
  };
  const [sidebarTab, setSidebarTab] = useState<"files" | "git">("files");
  const [trackedRepos, setTrackedRepos] = useState<string[]>([]);            // repos tracked for this worker (localStorage)
  const [repoStatus, setRepoStatus] = useState<Record<string, GitStatus | { error: string } | "loading">>({});
  const [discovered, setDiscovered] = useState<string[] | null>(null);       // add-repo picker (null = closed)
  const [commitMsg, setCommitMsg] = useState<Record<string, string>>({});    // per-repo commit message
  const [mentionSuggestions, setMentionSuggestions] = useState<string[]>([]);
  const [slashSuggestionsOpen, setSlashSuggestionsOpen] = useState(true);
  const [sugIdx, setSugIdx] = useState(0);
  const logRef = useRef<HTMLDivElement>(null);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const preserveRef = useRef<WorkerScrollPreservation | null>(null); // scroll-height baseline across a prepend read
  const stickRef = useRef(true);                   // whether to stay pinned to the bottom
  const key = selected ?? ASSIST;
  composerTabRef.current = key;
  const goal = selectedWorkerGoal(sessions, selected);
  // The live stream, but ONLY when it is the stream for the worker on screen. `subscribeWorker`
  // returns early while the socket is down, so selecting another worker can leave `workerChat`
  // pointing at the previous one indefinitely -- and these two rows sit under the conversation
  // claiming to describe it. `shown` already guards the messages this way; these did not, so
  // the panel could show one worker's activity under another's name.
  const liveWorker = workerChat?.nickname === (selected ?? ASSIST_STREAM) ? workerChat : undefined;
  // Work Claude started for itself, shown beside the composer. Session-scoped, so it
  // persists across turns and is deliberately not part of the message list.
  const workerTasks = liveWorker?.tasks;
  const workerSchedule = liveWorker?.schedule;
  // What the worker says it is doing right now. Named apart from the imported `workerStatus`
  // helper, which is a different thing entirely -- the session's idle/working label.
  const liveActivity = liveWorker?.status;
  // Only where there is reasoning to read. Asking any other provider returns an empty list, so
  // showing the toggle everywhere would offer a view that is always empty.
  const tracesEnabled = liveWorker?.provider === "cursor" || liveWorker?.provider === "pi";
  const [statusNow, setStatusNow] = useState(() => Date.now());
  // Reasoning traces the owner has opened, by turn id. Fetched on demand and kept only for the
  // session: the provider's own store holds them permanently, so caching them here would be a
  // second copy of something QiYan deliberately does not own. `null` means "fetching".
  // `null` means "fetching"; `{ error }` means the read failed and says why -- a trace that is
  // refused must not look like a trace that is empty.
  const [traces, setTraces] = useState<Record<string, TraceView>>({});
  // Messages shown as their markdown source instead of rendered, so any part can be selected as
  // written. A view choice only: not stored, and cleared with the tab.
  const [sourceRows, setSourceRows] = useState<ReadonlySet<string>>(() => new Set());
  const toggleSource = useCallback((rowKey: string) => setSourceRows((current) => {
    const next = new Set(current);
    if (!next.delete(rowKey)) next.add(rowKey);
    return next;
  }), []);
  const toggleTrace = useCallback((turnId: string) => {
    setTraces((current) => {
      // Open -> closed, and a fetch in flight is left alone rather than restarted.
      if (turnId in current) {
        if (current[turnId] === null) return current;
        const { [turnId]: _closed, ...rest } = current;
        return rest;
      }
      // The nickname and the subscription have to name the SAME worker, or the request pairs
      // one worker's name with another's subscription -- which the server now refuses, and
      // which would be a confusing refusal to debug from here.
      const nickname = selectedRef.current;
      const live = workerRef.current;
      const subscriptionId = live?.nickname === nickname ? live.subscriptionId : undefined;
      if (!nickname || !subscriptionId) return current;
      void api<{ entries: TraceEntry[] }>(
        `/api/sessions/${nickname}/trace?turnId=${encodeURIComponent(turnId)}&subscriptionId=${encodeURIComponent(subscriptionId)}`,
      )
        .then((result) => { setTraces((next) => (turnId in next ? { ...next, [turnId]: result.entries } : next)); })
        // A failure says so, in the row, with the server's own reason. The host distinguishes a
        // run that is not this agent's from one that has no reasoning, and that distinction is
        // worth nothing if the panel renders both as a toggle that springs back.
        .catch((error: unknown) => {
          const reason = typeof error === "object" && error !== null && typeof (error as { error?: unknown }).error === "string"
            ? (error as { error: string }).error
            : "could not read this turn's reasoning";
          setTraces((next) => (turnId in next ? { ...next, [turnId]: { error: reason } } : next));
        });
      return { ...current, [turnId]: null };
    });
  }, []);
  const selectedSession = selected === null ? assistantSession : sessions.find((session) => session.nickname === selected) ?? null;
  const slashSuggestions = slashSuggestionsOpen
    ? filterCommandSuggestions(text, selected === null ? ASSISTANT_COMMAND_SUGGESTIONS : WORKER_COMMAND_SUGGESTIONS)
    : [];
  const suggestionCount = slashSuggestions.length || mentionSuggestions.length;
  const selectedMappingId = selectedSession?.mappingId ?? null;
  const selectedRef = useRef(selected); selectedRef.current = selected; // for the WS handler's stale closure
  const sessionsRef = useRef(sessions); sessionsRef.current = sessions;
  const assistantSessionRef = useRef(assistantSession); assistantSessionRef.current = assistantSession;
  const workerRef = useRef<WorkerStreamState | null>(workerChat); workerRef.current = workerChat;
  const wsRef = useRef<WebSocket | null>(null);
  const workerSubscriptionTargetRef = useRef<WorkerSubscriptionTarget | null>(null);
  const workerPageLoaderRef = useRef<((nickname: string, subscriptionId: string, before?: string, retried?: boolean) => Promise<boolean>) | null>(null);
  const assistantHistoryAbortRef = useRef<AbortController | null>(null);
  const workerHistoryAbortRef = useRef<AbortController | null>(null);
  const workerHistoryAutoFillsRef = useRef(new Map<string, WorkerHistoryAutoFillState>());
  const workerTailRevisionRef = useRef("");
  const push = (k: string, m: Msg) => setLog((prev) => {
    const next = [...(prev[k] ?? []), m];
    return { ...prev, [k]: next.length > MAX_LIVE_LOG ? next.slice(next.length - MAX_LIVE_LOG) : next };
  });
  // Sends each worker has not taken in yet, by worker and mapping. They outlive the panel, which
  // holds one worker at a time, so a queued message is still shown after switching away and back.
  const pendingSendsRef = useRef(new Map<string, PendingWorkerSend[]>());
  const replaceWorker = useCallback((next: WorkerStreamState | null) => {
    const pendingKey = next ? workerPendingKey(next.nickname, next.mappingId) : "";
    const pending = next ? pendingSendsRef.current.get(pendingKey) : undefined;
    if (next && pending) {
      const reconciled = reconcilePendingSends(next, pending);
      next = reconciled.state;
      if (reconciled.pending.length > 0) pendingSendsRef.current.set(pendingKey, reconciled.pending);
      else pendingSendsRef.current.delete(pendingKey);
    }
    workerRef.current = next; setWorkerChat(next);
  }, []);
  // Mirrors replaceWorker: the ref is what callbacks with no deps read, the state is what
  // renders. Keeping them in one writer is what stops the two disagreeing about the run.
  const applyHistory = useCallback((next: Msg[]) => { historyRef.current = next; setHistory(next); }, []);

  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem("qiyan-theme", theme); }, [theme]);
  // A clock, only while a status line is on screen. The row reports how long ago the worker
  // last spoke, which is the whole point of it on a quiet turn -- but a ticker running when
  // nothing shows it would re-render the app forever for no one.
  useEffect(() => {
    if (liveActivity === undefined) return undefined;
    setStatusNow(Date.now());
    const timer = setInterval(() => { setStatusNow(Date.now()); }, 5000);
    return () => { clearInterval(timer); };
    // The MOMENT, not the object: a status update makes a new object every few seconds, and
    // depending on it tore down and rebuilt the interval each time.
  }, [liveActivity?.atMs]);
  // The scheduled-prompt row's "in 3m" counts down on the same clock, while that row shows.
  useEffect(() => {
    if (workerSchedule === undefined || liveActivity !== undefined) return undefined;
    setStatusNow(Date.now());
    const timer = setInterval(() => { setStatusNow(Date.now()); }, 15_000);
    return () => { clearInterval(timer); };
  }, [workerSchedule?.nextAt, workerSchedule === undefined, liveActivity === undefined]);

  const loadSessions = useCallback(async () => {
    try {
      const snapshot = await api<{ sessions: Session[]; assistant: Session }>("/api/sessions");
      setSessions(snapshot.sessions); setAssistantSession(snapshot.assistant);
    } catch { /* transient */ }
  }, []);
  const loadHistory = useCallback(async () => {
    assistantHistoryAbortRef.current?.abort();
    const abort = new AbortController();
    assistantHistoryAbortRef.current = abort;
    try {
      const p = await api<{ messages: Msg[]; hasOlder: boolean }>(`/api/assistant/messages?limit=${PAGE}`, { signal: abort.signal });
      if (assistantHistoryAbortRef.current !== abort) return;
      const loaded = historyRef.current;
      const refreshed = mergeAssistantHistoryPage(loaded, p.messages);
      applyHistory(refreshed.messages);
      // `p.hasOlder` answers "is anything older than this page", which describes the run only
      // when the page became the run. Re-arming it after a merge put the "load older" affordance
      // back on a conversation already paged to its first message.
      if (refreshed.replaced) setHasOlder((current) => ({ ...current, [ASSIST]: p.hasOlder }));
      // A merge appends to the tail without widening the render window, so each row it adds below
      // pushes one off the top and the text under a scrolled-back reader slides. Same remedy as a
      // live arrival: widen by what arrived, and only while they are not pinned to the bottom.
      const appended = refreshed.messages.length - loaded.length;
      if (!stickRef.current && appended > 0) setVisible((value) => value + appended);
    }
    catch { /* transient */ }
    finally {
      if (assistantHistoryAbortRef.current === abort) assistantHistoryAbortRef.current = null;
    }
  }, [applyHistory]);
  // One history page: the newest (`before` undefined) or the one older than `before`. Every newest
  // read that is still owed -- a new subscription, a replay gap, a discontinuity, a dead cursor --
  // is taken up when this one ends, so nothing waits on a timer.
  const loadWorkerPage = useCallback(async (nickname: string, subscriptionId: string, before?: string, retried = false): Promise<boolean> => {
    const current = workerRef.current;
    if (!current || current.nickname !== nickname || current.subscriptionId !== subscriptionId) return false;
    const started = beginWorkerHistory(current, before === undefined);
    if (!started.started) return false;
    replaceWorker(started.state);
    const abort = new AbortController();
    workerHistoryAbortRef.current = abort;
    try {
      const cursor = before === undefined ? "" : `&before=${encodeURIComponent(before)}`;
      const page = await api<WorkerSnapshot>(`/api/sessions/${nickname}/messages?limit=${PAGE}${cursor}&subscriptionId=${encodeURIComponent(subscriptionId)}`, { signal: abort.signal });
      const latest = workerRef.current;
      if (!latest || latest.nickname !== nickname || latest.subscriptionId !== subscriptionId) return true;
      const merged = applyWorkerSnapshot(latest, page, before);
      replaceWorker(merged);
      setHasOlder((value) => ({ ...value, [nickname]: merged.hasOlder }));
    } catch (error) {
      // Aborted by a resubscribe, which already reset the read state and may have started a newer
      // read: this one neither failed nor owns `historyInFlight` any more.
      if (abort.signal.aborted) return true;
      const latest = workerRef.current;
      if (latest?.nickname === nickname && latest.subscriptionId === subscriptionId) {
        const reason = String((error as { error?: string }).error ?? error);
        // A stale cursor is not a failure to report, it is a cursor to throw away: it pins a window
        // a live worker moves constantly. Re-read the newest page for a fresh one -- once: a worker
        // writing steadily can fail that read the same way, and retrying without a ceiling spins.
        const stale = !retried && (reason.includes("cursor is stale") || reason.includes("transcript changed during"));
        const failed = stale ? resetWorkerHistory(latest) : failWorkerHistory(latest, before === undefined);
        replaceWorker(failed);
        if (stale) queueMicrotask(() => { void workerPageLoaderRef.current?.(nickname, subscriptionId, undefined, true); });
        // One report per run of failures: a newest read is retried, and each retry would say it again.
        else if (failed.reloadFailures <= 1) push(nickname, { role: "assistant", body: `Error: ${reason}`, at: Date.now() });
      }
    } finally {
      if (workerHistoryAbortRef.current === abort) workerHistoryAbortRef.current = null;
      const latest = workerRef.current;
      if (latest?.nickname === nickname && latest.subscriptionId === subscriptionId && latest.reloadPending && !latest.historyInFlight) {
        // A retry after a failure waits a little: a busy shared or ssh read clears in moments, not microseconds.
        const delay = latest.reloadFailures === 0 ? 0 : latest.reloadFailures === 1 ? 500 : 2_000;
        window.setTimeout(() => { void workerPageLoaderRef.current?.(nickname, subscriptionId); }, delay);
      }
    }
    return true;
  }, [replaceWorker]);
  workerPageLoaderRef.current = loadWorkerPage;
  // Read the latest mapping without closing over the whole session list.
  const previewMapping = useCallback((session: string | null) => {
    const current = session ? sessionsRef.current.find(s => s.nickname === session) : assistantSessionRef.current;
    return current?.mappingId ?? "";
  }, []);
  const rawUrl = useCallback((path: string, session: string | null) => {
    const id = session ? "worker:" + encodeURIComponent(session) : "qiyan";
    const query = new URLSearchParams({ path, mappingId: previewMapping(session) });
    return `/api/v1/conversations/${id}/preview?${query}${TOKEN_Q}`;
  }, [previewMapping]);
  useEffect(() => {
    if (preview?.mappingId !== undefined && preview.mappingId !== previewMapping(preview.session ?? null))
      setPreview(null);
  }, [preview, sessions, assistantSession, previewMapping]);
  const openPreview = useCallback((path: string, session: string | null) => {
    setSrcMode(false);
    const url = rawUrl(path, session);
    const file = { title: path, path, session, mappingId: previewMapping(session) };
    if (IMG_EXT.test(path)) { setPreview({ kind: "image", ...file, url }); return; }
    // `noreferrer`, not just `noopener`. A previewed document runs scripts, and this tab's own URL
    // can carry ?token=; without this the browser puts that URL in the preview's `document.referrer`,
    // handing the access token to the very document the server stripped it from. `noopener` does
    // not suppress the referrer -- only `noreferrer` does (and it implies `noopener`).
    if (TAB_EXT.test(path)) { window.open(url, "_blank", "noopener,noreferrer"); return; }
    const loading: Preview = { kind: "loading", ...file };
    setPreview(loading);
    const finish = (next: Preview) => setPreview(current => current === loading ? next : current);
    void readTextStream(url)
      .then(({ text, truncated }) => finish({ kind: "text", ...file, text, truncated }))
      .catch(e => finish({ kind: "error", ...file, error: e?.error ?? "unavailable" }));
  }, [rawUrl, previewMapping]);
  const loadDir = useCallback(async (nickname: string | null, path: string, replaceRoot = false) => {
    const route = nickname === null
      ? `/api/filesystem?path=${encodeURIComponent(path)}`
      : `/api/files/${nickname}?path=${encodeURIComponent(path)}`;
    try {
      const r = await api<FileResult>(route);
      if ("kind" in r && r.kind === "dir") {
        const key = nickname === null && replaceRoot ? r.path : path;
        if (nickname === null && replaceRoot) {
          setFilesystemRoot(r.path); setFilesystemPath(r.path); setExpanded(new Set()); setDirs({ [key]: r.entries });
        } else setDirs((d) => ({ ...d, [key]: r.entries }));
      } else if (nickname === null && replaceRoot && "kind" in r && r.kind === "file") {
        setFilesystemPath(r.path); openPreview(r.path, null);
      } else setDirs((d) => ({ ...d, [path]: { error: "not a directory" } }));
    } catch (e) {
      const error = { error: (e as { error?: string }).error ?? "unavailable" };
      if (nickname === null && replaceRoot) { setFilesystemRoot(path); setDirs({ [path]: error }); }
      else setDirs((d) => ({ ...d, [path]: error }));
    }
  }, [openPreview]);
  const toggleDir = (nickname: string | null, path: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path); else { next.add(path); if (!dirs[path]) void loadDir(nickname, path); }
    return next;
  });

  const subscribeWorker = useCallback((socket: WebSocket | null, nickname: string | null) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const previous = workerRef.current;
    const streamNickname = nickname ?? ASSIST_STREAM;
    const session = nickname
      ? sessionsRef.current.find((candidate) => candidate.nickname === nickname)
      : assistantSessionRef.current ?? undefined;
    const mappingId = session?.mappingId ?? "";
    const target = session ? { socket, nickname: streamNickname, mappingId } : null;
    if (target && sameWorkerSubscriptionTarget(workerSubscriptionTargetRef.current, target)
      && previous?.nickname === streamNickname && previous.mappingId === mappingId) return;
    workerHistoryAbortRef.current?.abort();
    workerHistoryAbortRef.current = null;
    workerHistoryAutoFillsRef.current.clear();
    const sameWorker = previous?.nickname === streamNickname && previous.mappingId === mappingId;
    if (!session) {
      workerSubscriptionTargetRef.current = null;
      replaceWorker(null);
      socket.send(JSON.stringify({ type: "worker/unsubscribe", requestId: createBrowserUuid() }));
      return;
    }
    workerSubscriptionTargetRef.current = target;
    const requestId = createBrowserUuid();
    const resume = sameWorker && previous?.subscriptionId
      ? { subscriptionId: previous.subscriptionId, afterSeq: previous.lastSeq }
      : undefined;
    // Another worker's panel starts empty and reads its newest page; nothing of it is kept here.
    replaceWorker(beginWorkerSubscription(streamNickname, session.provider ?? "codex", requestId, mappingId, previous));
    socket.send(JSON.stringify({ type: "worker/subscribe", nickname: streamNickname, requestId,
      ...(resume ? { resumeSubscriptionId: resume.subscriptionId, afterSeq: resume.afterSeq } : {}) }));
  }, [replaceWorker]);

  useEffect(() => () => assistantHistoryAbortRef.current?.abort(), []);
  useEffect(() => () => workerHistoryAbortRef.current?.abort(), []);
  useEffect(() => { void loadSessions(); }, [loadSessions]);
  useEffect(() => { void loadHistory(); }, [loadHistory]);
  useEffect(() => { // WebSocket live updates
    const presence = browserPresence();
    let ws: WebSocket, stop = false;
    let serverVersion: string | undefined;
    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
      wsRef.current = ws;
      ws.onopen = () => {
        setLive(true);
        // Close the gap between the last durable fetch and this socket generation. Worker finals
        // delivered while the browser was disconnected remain in the owner transcript.
        void loadHistory();
        subscribeWorker(ws, selectedRef.current);
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        if (workerSubscriptionTargetRef.current?.socket === ws) workerSubscriptionTargetRef.current = null;
        setLive(false); if (!stop) setTimeout(connect, 2000);
      };
      ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; }
        if ((m.type === "error" && m.code === "protocol") ||
          (m.type === "sessions" && serverVersion && m.serverVersion && m.serverVersion !== serverVersion)) {
          stop = true;
          location.reload();
          return;
        }
        if (m.type === "sessions") {
          if (m.presence) presence.attach(ws);
          serverVersion = m.serverVersion;
          sessionsRef.current = m.sessions;
          assistantSessionRef.current = m.assistant;
          setSessions(m.sessions); setAssistantSession(m.assistant);
          subscribeWorker(ws, selectedRef.current);
        }
        else if (m.type === "message") { push(ASSIST, { ...(typeof m.id === "string" ? { id: m.id } : {}), role: "assistant", body: m.body, at: m.at, ...(typeof m.worker === "string" ? { worker: m.worker } : {}), ...(typeof m.origin === "string" ? { origin: m.origin } : {}) }); if (selectedRef.current === null && !stickRef.current) setVisible((v) => v + 1); }
        else if (m.type === "worker/subscribed") {
          const current = workerRef.current;
          if (!current || current.nickname !== m.nickname || current.requestId !== m.requestId || typeof m.subscriptionId !== "string") return;
          const acknowledged = acknowledgeWorkerSubscription(current, m.subscriptionId, typeof m.mappingId === "string" ? m.mappingId : "", {
            sharedPending: m.sharedPending === true, resumed: m.resumed === true, replayGap: m.replayGap === true,
            latestSeq: Number.isSafeInteger(m.latestSeq) ? m.latestSeq : undefined,
          });
          if (acknowledged.sharedPending) pendingSendsRef.current.delete(workerPendingKey(acknowledged.nickname, acknowledged.mappingId));
          replaceWorker(acknowledged);
          if (acknowledged.reloadPending) void workerPageLoaderRef.current?.(m.nickname, m.subscriptionId);
        } else if (m.type === "worker/pending") {
          const current = workerRef.current;
          if (!current) return;
          const next = receiveWorkerPending(current, m);
          if (next !== current) replaceWorker(next);
        } else if (m.type === "worker/event") {
          const current = workerRef.current;
          if (!current) return;
          const next = receiveWorkerEvent(current, m as WorkerEventEnvelope);
          if (next === current) return;
          replaceWorker(next);
          if (!stickRef.current) setVisible((value) => value + 1);
          // A gap or discontinuity owes a newest read; one in flight takes it up when it ends.
          if (next.reloadPending && next.subscriptionId) void workerPageLoaderRef.current?.(next.nickname, next.subscriptionId);
        } else if (m.type === "worker/state") {
          const current = workerRef.current;
          if (!current) return;
          const next = receiveWorkerState(current, m as WorkerStateEnvelope);
          if (next !== current) replaceWorker(next);
        } else if (m.type === "worker/subscription-error") {
          const current = workerRef.current;
          if (current && current.requestId === m.requestId) {
            workerSubscriptionTargetRef.current = null;
            push(current.nickname, { role: "assistant", body: `[worker stream unavailable: ${m.code ?? "error"}]`, at: Date.now() });
          }
        } }; // grow the window while scrolled up so a live append doesn't slide/jump
    };
    connect();
    return () => { presence.dispose(); stop = true; try { ws.close(); } catch { /* closing */ } };
  }, [loadHistory, replaceWorker, subscribeWorker]);

  // On tab switch: reset the render window, pin to bottom, and lazily load the transcript + file root.
  useEffect(() => {
    setVisible(RENDER_CAP); stickRef.current = true; preserveRef.current = null; setSourceRows(new Set());
    // Each tab keeps its own unsent draft, so switching away to check something does not cost
    // you what you were writing.
    setText(readDraft(selected ?? ASSIST));
    subscribeWorker(wsRef.current, selected);
    setDirs({}); setExpanded(new Set());
    // Deliberately no directory read here. The tree below loads its root when the explorer is
    // actually open -- see the effect that follows -- so switching tabs costs nothing until you
    // ask to see files.
    if (selected === null) setSidebarTab("files");
  }, [selected, selectedMappingId, subscribeWorker]);

  // The lazy half: load the root only once the explorer is open and has nothing for this tab yet.
  // Keyed on all of them, so opening the panel loads it, and switching tabs while it is open
  // reloads it. The rule itself lives in explorerRootToLoad, where it can be tested.
  //
  // `inFlightRootRef` is what stops it firing twice. This effect and the tab-switch reset above run
  // in the same commit, so this one first sees the PREVIOUS tab's `dirs`, and then runs again on
  // the reset `{}` identity -- and `dirs` cannot show a request that has not answered yet.
  const inFlightRootRef = useRef<string | null>(null);
  useEffect(() => {
    const request = explorerRootToLoad({
      open: explorerOpen,
      tab: sidebarTab,
      selected,
      filesystemRoot,
      isLoaded: (key) => dirs[key] !== undefined,
    });
    // Deliberately NOT cleared here. Collapsing while a listing is in flight would drop the ref,
    // and reopening before the response lands would issue the same request again. `.finally` is the
    // only thing that clears it -- `loadDir` catches its own errors, so it always runs -- and the
    // ref is consulted only when the identical request is regenerated, which means it is still
    // wanted.
    if (!request) return;
    const signature = explorerRequestSignature(request);
    if (inFlightRootRef.current === signature) return;
    inFlightRootRef.current = signature;
    void loadDir(request.session, request.path, request.replaceRoot).finally(() => {
      // Cleared only if nothing newer was issued meanwhile. Either outcome leaves the key present
      // in `dirs` -- entries on success, an `{error}` on failure -- so this cannot re-fire.
      if (inFlightRootRef.current === signature) inFlightRootRef.current = null;
    });
  }, [explorerOpen, sidebarTab, selected, dirs, filesystemRoot, loadDir]);
  // Git is the other half of the same collapsed sidebar, and costs a status request per tracked
  // repo. Switching workers with it selected but the sidebar shut was paying that for a panel
  // nobody could see.
  useEffect(() => {
    if (explorerOpen && selected && sidebarTab === "git") {
      const saved = JSON.parse(localStorage.getItem(`qiyan-git:${selected}`) || "[]") as string[];
      setTrackedRepos(saved); setDiscovered(null);
      saved.forEach((r) => loadRepoStatus(selected, r));
    }
  }, [selected, sidebarTab, explorerOpen]); // eslint-disable-line

  // The visible conversation: QiYan uses its durable owner history; the worker uses only the
  // foreground subscription's Codex snapshot/live reducer plus ephemeral exec/error cards.
  const shown: Msg[] = useMemo(() => {
    const streamNickname = selected ?? ASSIST_STREAM;
    const workerMessages: Msg[] = workerChat?.nickname === streamNickname ? workerChat.messages : [];
    const assistantLive = selected === null ? workerMessages.filter((message) => message.role !== "you" && message.role !== "event") : [];
    const base = selected === null
      ? mergeAssistantConversation([...history, ...(log[ASSIST] ?? [])], assistantLive)
      : interleaveByTime(workerMessages, log[selected] ?? []);
    return base.filter((m) => m.body.trim());
  }, [selected, workerChat, log, history]);
  const rendered = shown.slice(Math.max(0, shown.length - visible));
  const tailRevision = workerViewportRevision(key, rendered, goal ? `${goal.status}\0${goal.objective}` : "");

  // Keep scroll position when prepending older messages; otherwise stay pinned to the bottom.
  useLayoutEffect(() => {
    const el = logRef.current; if (!el) return;
    const previousRevision = workerTailRevisionRef.current;
    const preservation = preserveRef.current;
    const preservePending = preservation !== null;
    if (preservePending) {
      const advanced = advanceWorkerScrollPreservation(preservation, el.scrollHeight);
      el.scrollTop += advanced.scrollDelta;
      preserveRef.current = advanced.state;
    }
    else applyWorkerTailFollow({
      viewport: el,
      pinned: stickRef.current,
      preservePending,
      previousRevision,
      nextRevision: tailRevision,
    });
    workerTailRevisionRef.current = tailRevision;
  }, [rendered.length, tailRevision, selected, loadingOlder, goal?.objective, goal?.status]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || (selected === null && assistantHistoryAbortRef.current)) return;
    const el = logRef.current;
    const assistantCursor = selected === null ? historyRef.current[0]?.at : undefined;
    const workerCursor = selected !== null && workerChat?.nickname === selected ? workerChat.olderCursor : undefined;
    // A retry that also went stale leaves no cursor, and nothing reinstalls one -- so scrolling
    // up would silently do nothing until the panel resubscribed. Re-read the newest page here
    // instead: user-paced, so it is bounded by scrolling rather than by a timer or recursion,
    // and it re-establishes a cursor for the next attempt.
    if (selected !== null && workerCursor === undefined && hasOlder[selected]
      && workerChat?.nickname === selected && workerChat.subscriptionId && !workerChat.historyInFlight) {
      void loadWorkerPage(selected, workerChat.subscriptionId);
      return;
    }
    if (assistantCursor === undefined && workerCursor === undefined) return;
    setLoadingOlder(true);
    if (el) preserveRef.current = { height: el.scrollHeight, pending: true };
    let assistantAbort: AbortController | null = null;
    try {
      if (selected !== null) {
        const active = workerRef.current;
        if (active?.nickname === selected && active.subscriptionId && workerCursor !== undefined) {
          await loadWorkerPage(selected, active.subscriptionId, workerCursor);
          setVisible((value) => value + PAGE);
        }
        return;
      }
      const path = `/api/assistant/messages?limit=${PAGE}&before=${assistantCursor}`;
      const abort = new AbortController();
      assistantAbort = abort;
      assistantHistoryAbortRef.current = abort;
      const p = await api<{ messages: Msg[]; hasOlder: boolean }>(path, { signal: abort.signal });
      if (assistantHistoryAbortRef.current !== abort) return;
      // Read the run from the ref, never the closure. `loadHistory` writes the ref synchronously
      // and the state at default priority, so between those two a discrete event can re-enter
      // this callback from the render before it -- whose closure still holds the pre-merge run.
      // Prepending onto that would drop exactly the rows the merge just recovered, which are the
      // ones no live path can supply again.
      const loaded = historyRef.current;
      // The `before` cursor is INCLUSIVE, so dedup the boundary rows we already have (by id).
      const existing = new Set(loaded.map((m) => m.id).filter(Boolean));
      const fresh = p.messages.filter((m) => !m.id || !existing.has(m.id));
      if (fresh.length) {
        applyHistory([...fresh, ...loaded]);
        setVisible((v) => v + fresh.length);
      } else preserveRef.current = null;
      // Stop paging if the server has no more OR this fetch made no progress (avoids re-fetching the
      // same boundary page forever when >limit rows share one millisecond).
      setHasOlder((h) => ({ ...h, [key]: p.hasOlder && fresh.length > 0 }));
    } catch { preserveRef.current = null; } finally {
      if (assistantAbort && assistantHistoryAbortRef.current === assistantAbort) assistantHistoryAbortRef.current = null;
      preserveRef.current = settleWorkerScrollPreservation(preserveRef.current);
      setLoadingOlder(false);
    }
  }, [loadingOlder, selected, workerChat, key, loadWorkerPage, applyHistory]);

  // Tool-heavy turns can yield a native page with few or no visible messages. Fill the foreground
  // viewport and cross its latest terminal-turn boundary; both searches stay capped and older
  // history remains lazy on scroll-up.
  useLayoutEffect(() => {
    if (selected === null || !workerChat || workerChat.nickname !== selected || !workerChat.subscriptionId) return;
    const key = `${selected}:${workerChat.subscriptionId}`;
    const previous = workerHistoryAutoFillsRef.current.get(key);
    if (!workerChat.olderCursor || workerChat.historyInFlight || loadingOlder || previous?.cursor === workerChat.olderCursor) return;
    const el = logRef.current;
    if (!el) return;
    const cursor = nextWorkerHistoryAutoFill({
      hasOlder: workerChat.hasOlder,
      historyInFlight: workerChat.historyInFlight,
      loadingOlder,
      cursor: workerChat.olderCursor,
      attempts: previous?.attempts ?? 0,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    });
    if (!cursor) {
      workerHistoryAutoFillsRef.current.set(key, { attempts: previous?.attempts ?? 0, cursor: workerChat.olderCursor });
      return;
    }
    workerHistoryAutoFillsRef.current.set(key, { attempts: (previous?.attempts ?? 0) + 1, cursor });
    queueMicrotask(() => {
      const current = workerRef.current;
      if (current?.nickname === selected && current.subscriptionId === workerChat.subscriptionId) {
        const load = workerPageLoaderRef.current?.(selected, workerChat.subscriptionId!, cursor);
        void load?.then((started) => {
          if (started) return;
          const consumed = workerHistoryAutoFillsRef.current.get(key);
          const released = releaseWorkerHistoryAutoFill(consumed, cursor);
          if (released) workerHistoryAutoFillsRef.current.set(key, released);
        });
      }
    });
  }, [selected, workerChat, loadingOlder]);

  const onScroll = () => {
    const el = logRef.current; if (!el) return;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - BOTTOM_PX;
    stickRef.current = atBottom;
    // Returning to the bottom releases everything scrolling up revealed. Without this the
    // window only ever ratchets open: REVEAL_STEP widens it, and every message arriving while
    // you are scrolled up widens it by one more to hold your place, so a long conversation
    // ended up rendering its entire history and never collapsed back to the recent window.
    if (atBottom && visible > RENDER_CAP) setVisible(RENDER_CAP);
    if (el.scrollTop <= TOP_PX) {
      if (visible < shown.length) { preserveRef.current = { height: el.scrollHeight, pending: false }; setVisible((v) => Math.min(v + REVEAL_STEP, shown.length)); }
      else if (hasOlder[key] && !loadingOlder) void loadOlder();
    }
  };

  const requestOlder = () => {
    const el = logRef.current;
    if (visible < shown.length) {
      if (el) preserveRef.current = { height: el.scrollHeight, pending: false };
      setVisible((value) => Math.min(value + REVEAL_STEP, shown.length));
      return;
    }
    void loadOlder();
  };

  // Busy means "there is something to stop": a running turn, or background work that outlives
  // its turn and would otherwise leave no way back to idle.
  const workerBusy = selectedSession?.nativeStatus === "active";
  const stopWorker = async () => {
    if (!selected || stopping) return;
    setStopping(true);
    try {
      await api<{ ok: boolean; error?: string }>(`/api/sessions/${selected}/interrupt`, { method: "POST" });
    } catch (error) {
      // api() throws the parsed body on a non-2xx, so the reason lives on `.error` -- reading
      // the object with String() printed "[object Object]" and told the user nothing.
      push(selected, { role: "assistant", body: `[system] stop failed: ${(error as { error?: string }).error ?? error}`, at: Date.now() });
    } finally { setStopping(false); }
  };

  const onText = (v: string) => {
    setText(v); writeDraft(key, v); setSugIdx(0); setSlashSuggestionsOpen(true);
    const at = /(?:^|\s)@([a-z0-9_-]*)$/i.exec(v); // @-autocomplete of worker nicknames
    setMentionSuggestions(at ? sessions.map((s) => s.nickname).filter((n) => n.startsWith(at[1].toLowerCase())).slice(0, 6) : []);
  };
  const pickMentionSuggestion = (nick: string) => {
    setText((t) => { const next = t.replace(/@[a-z0-9_-]*$/iu, `@${nick} `); writeDraft(key, next); return next; });
    setMentionSuggestions([]);
  };
  const pickCommandSuggestion = (suggestion: CommandSuggestion) => {
    setText(suggestion.insert); writeDraft(key, suggestion.insert); setSlashSuggestionsOpen(false); setMentionSuggestions([]);
  };
  const targetWorkerFromRelay = (nickname: string) => {
    setText((draft) => { const next = workerMentionDraft(draft, nickname); writeDraft(key, next); return next; });
    setMentionSuggestions([]); setSlashSuggestionsOpen(false);
    window.requestAnimationFrame(() => {
      const input = composerInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  };

  // `!cmd` in a worker tab runs a one-shot shell command in that worker's project dir; the output is an
  // ephemeral card (not persisted).
  const runExec = async (cmd: string) => {
    if (!cmd || !selected) return;
    stickRef.current = true;
    push(selected, { role: "you", body: "$ " + cmd, at: Date.now() });
    try {
      const r = await api<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; truncated: boolean; error?: string }>("/api/exec", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: selected, command: cmd }) });
      const out = [r.stdout, r.stderr].filter(Boolean).join("\n") || "(no output)";
      const status = r.error ? `error: ${r.error}` : r.timedOut ? "timed out" : `exit ${r.exitCode}`;
      push(selected, { role: "assistant", body: "```\n" + out + (r.truncated ? "\n… [truncated]" : "") + "\n```\n`" + status + "`", at: Date.now() });
    } catch (e) { push(selected, { role: "assistant", body: `[exec failed: ${(e as { error?: string })?.error ?? e}]`, at: Date.now() }); }
  };

  const runWorkerCommand = async (command: WorkerCommand, raw: string) => {
    if (!selected) return;
    const nickname = selected;
    stickRef.current = true;
    push(nickname, { role: "you", body: raw, at: Date.now() });
    if (command.kind === "help") { push(nickname, { role: "assistant", body: WORKER_GOAL_HELP, at: Date.now() }); return; }
    if (command.kind === "error") { push(nickname, { role: "assistant", body: `[goal command: ${command.message}]`, at: Date.now() }); return; }
    try {
      await api<{ ok: boolean; error?: string }>(`/api/sessions/${selected}/goal`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ requestId: createBrowserUuid(), action: command.action, ...(command.action === "set" ? { objective: command.objective } : {}) }),
      });
      push(nickname, { role: "assistant", body: `[goal ${command.action} succeeded]`, at: Date.now() });
      void loadSessions();
    } catch (error) {
      push(nickname, { role: "assistant", body: `[goal command failed: ${(error as { error?: string })?.error ?? error}]`, at: Date.now() });
    }
  };

  const send = async () => {
    const t = text.trim(); if (!t) return;
    if (selected && t.startsWith("!")) { setText(""); writeDraft(key, ""); setMentionSuggestions([]); setSlashSuggestionsOpen(false); void runExec(t.slice(1).trim()); return; }
    const workerCommand = selected ? parseWorkerCommand(t) : null;
    if (workerCommand) { setText(""); writeDraft(key, ""); setMentionSuggestions([]); setSlashSuggestionsOpen(false); void runWorkerCommand(workerCommand, t); return; }
    const m = /^@([a-z0-9][a-z0-9_-]*)\s+([\s\S]+)$/.exec(t);
    const redirect = m && sessions.some((s) => s.nickname === m[1]) ? m[1] : null;
    const target = redirect ?? selected ?? undefined;
    const body = redirect ? m![2] : t;
    setText(""); setMentionSuggestions([]); setSlashSuggestionsOpen(false); stickRef.current = true;
    // Storage is NOT cleared here: it follows the outcome, so a failure can hand the text back.
    const clientInputId = target ? createBrowserUuid() : undefined;
    const active = workerRef.current;
    const inputDisplayMode = workerInputDisplayMode(
      sessions.find((candidate) => candidate.nickname === target)?.provider,
      Boolean(target && target === selected && clientInputId),
    );
    if (inputDisplayMode === "optimistic" && target && clientInputId) {
      const session = sessions.find((candidate) => candidate.nickname === target);
      const mappingId = session?.mappingId ?? "";
      const timeline = active?.nickname === target && active.mappingId === mappingId
        ? active
        : beginWorkerSubscription(target, session?.provider ?? "codex", createBrowserUuid(), mappingId);
      const sentAt = Date.now();
      if (!timeline.sharedPending) {
        const pendingKey = workerPendingKey(target, mappingId);
        const queued = pendingSendsRef.current.get(pendingKey) ?? [];
        pendingSendsRef.current.set(pendingKey, [...queued, { clientId: `to:web:${clientInputId}`, body, at: sentAt }]);
      }
      replaceWorker(addOptimisticWorkerMessage(timeline, `to:web:${clientInputId}`, body, sentAt));
    } else if (inputDisplayMode === "ephemeral") {
      push(key, {
        ...(selected === null && redirect && clientInputId ? { id: `web:${clientInputId}` } : {}),
        role: "you", body: redirect && redirect !== selected ? `→ @${redirect}  ${body}` : body, at: Date.now(),
      });
    }
    const removeRejectedOptimisticMessage = () => {
      if (!target || !clientInputId) return;
      for (const [pendingKey, sends] of pendingSendsRef.current) {
        const kept = sends.filter((send) => send.clientId !== `to:web:${clientInputId}`);
        if (kept.length === sends.length) continue;
        if (kept.length > 0) pendingSendsRef.current.set(pendingKey, kept);
        else pendingSendsRef.current.delete(pendingKey);
      }
      if (target !== selected) return;
      const current = workerRef.current;
      if (current?.nickname === target) replaceWorker(removeOptimisticWorkerMessage(current, `to:web:${clientInputId}`));
    };
    // The draft is only surrendered once the server has it. A failed send used to clear the
    // composer AND delete the optimistic bubble, so a long message existed nowhere at all.
    const restore = (): void => {
      // Only touch the composer if the sending tab is still the one on screen. There is ONE
      // composer, so writing into it from another tab put this message in the wrong box -- and
      // writing `current` under the sending tab's key overwrote THAT tab's draft with an
      // unrelated one. Away from it, the text goes back to its own tab silently, which is where
      // the failure notice is already sent.
      // Away from the sending tab, only put the text back if that tab's draft is still the one
      // that was sent. Typing into it after sending, then switching away, would otherwise have
      // the response overwrite the newer text -- the same loss this exists to prevent.
      if (composerTabRef.current !== key) { if (readDraft(key).trim() === t) writeDraft(key, t); return; }
      // Written inside the updater so storage and the composer never disagree: writing `t`
      // unconditionally overwrote a draft typed during the round trip, which is the loss this
      // whole change exists to prevent.
      setText((current) => { const next = current ? current : t; writeDraft(key, next); return next; });
    };
    try { const r = await api<{ ok: boolean; error?: string; clientUserMessageId?: string }>("/api/input", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: body, target, ...(clientInputId ? { clientInputId } : {}), ...(selected === null && redirect ? { echoInAssistant: true } : {}) }) });
      if (!r.ok) { restore(); removeRejectedOptimisticMessage(); push(key, { role: "assistant", body: `[send failed: ${r.error ?? ""} — your message is back in the box]`, at: Date.now() }); }
      else if (composerTabRef.current === key) setText((current) => { writeDraft(key, current); return current; });
      else if (readDraft(key).trim() === t) writeDraft(key, ""); }
    catch (e) { removeRejectedOptimisticMessage(); restore(); push(key, { role: "assistant", body: `[send error: ${(e as { error?: string }).error ?? e} — your message is back in the box]`, at: Date.now() }); }
  };

  const fileInput = useRef<HTMLInputElement>(null);
  // A count, not a flag: a paste during an upload runs alongside it, and the first to finish must
  // not mark the other done.
  const [uploads, setUploads] = useState(0);
  const uploading = uploads > 0;
  // Send a file: the backend stores it and returns its path, which we append to the composer so the
  // assistant/worker reads it by path (no download needed — the path is clickable to preview).
  // The path goes to the tab the upload started in. If another tab is showing by the time it
  // lands, only that tab's saved draft changes; the box on screen belongs to the other tab.
  const uploadFile = async (f: File) => {
    const appendPath = (text: string, path: string) => (text ? text.replace(/\s*$/u, " ") : "") + path + " ";
    setUploads((n) => n + 1);
    try {
      const r = await fetch(`/api/upload?name=${encodeURIComponent(f.name)}${TOKEN_Q}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: f });
      const b = await r.json();
      if (!r.ok || !b.path) push(key, { role: "assistant", body: `[upload failed: ${b.error ?? r.status}]`, at: Date.now() });
      else if (composerTabRef.current !== key) writeDraft(key, appendPath(readDraft(key), b.path));
      else setText((t) => { const next = appendPath(t, b.path); writeDraft(key, next); return next; });
    } catch { push(key, { role: "assistant", body: "[upload error]", at: Date.now() }); } finally { setUploads((n) => n - 1); }
  };
  // Pasted or dropped files go through the same upload, one after another so the paths land in
  // order. A pasted screenshot arrives as "image.png" every time; a timestamped name says what it is.
  const uploadFiles = async (files: readonly File[], pasted: boolean) => {
    for (const f of files) {
      if (!pasted || (f.name && f.name !== "image.png")) { await uploadFile(f); continue; }
      const stamp = new Date().toISOString().replace(/\.\d+Z$/u, "").replace(/[-:]/gu, "").replace("T", "-");
      await uploadFile(new File([f], `pasted-${stamp}.${PASTED_IMAGE_EXT[f.type] ?? "bin"}`, { type: f.type }));
    }
  };
  // Office apps put a picture of the copied cells or text beside the text itself, as plain and
  // rich text; that paste is text, and stays the browser's. A file copied in Finder or Explorer
  // carries only its name as plain text, and a browser's "Copy image" only HTML: both upload.
  const onComposerPaste = (e: React.ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    const types = [...e.clipboardData.types];
    const richText = types.includes("text/plain") && (types.includes("text/html") || types.includes("text/rtf"));
    if (files.length === 0 || richText) return;
    e.preventDefault();
    void uploadFiles(files, true);
  };
  const [dropping, setDropping] = useState(false);
  const dragHasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");
  const onComposerDragOver = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setDropping(true);
  };
  const onComposerDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
  };
  const onComposerDrop = (e: React.DragEvent) => {
    setDropping(false);
    const files = [...e.dataTransfer.files];
    if (files.length === 0) return;
    e.preventDefault();
    void uploadFiles(files, false);
  };
  // Dropping files is now something the page invites, so a near miss beside the box must not
  // make the browser open the file in place of the app.
  useEffect(() => {
    const guard = (e: DragEvent) => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault(); };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => { window.removeEventListener("dragover", guard); window.removeEventListener("drop", guard); };
  }, []);

  const onKey = (e: React.KeyboardEvent) => {
    if (suggestionCount > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setSugIdx((i) => (i + 1) % suggestionCount); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setSugIdx((i) => (i - 1 + suggestionCount) % suggestionCount); return; }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const index = sugIdx % suggestionCount;
        if (slashSuggestions.length > 0) pickCommandSuggestion(slashSuggestions[index]!);
        else pickMentionSuggestion(mentionSuggestions[index]!);
        return;
      }
      if (e.key === "Escape") { e.preventDefault(); setSlashSuggestionsOpen(false); setMentionSuggestions([]); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
  };

  // Tree write ops (backend-agnostic quick wins).
  const newEntry = (op: "mkfile" | "mkdir", parent: string) => {
    const name = window.prompt(op === "mkdir" ? "New folder name" : "New file name")?.trim();
    if (!name || !selected) return;
    void api("/api/fs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, session: selected, path: parent ? `${parent}/${name}` : name }) })
      .then(() => { setExpanded((s) => new Set(s).add(parent)); void loadDir(selected, parent); })
      .catch((e) => alert((e as { error?: string })?.error ?? "create failed"));
  };
  const explorerUploadInput = useRef<HTMLInputElement>(null);
  const explorerUploadTarget = useRef<{ directory: string; session: string | null } | null>(null);
  const [explorerUploading, setExplorerUploading] = useState(false);
  const chooseExplorerUpload = (directory: string, session: string | null) => {
    explorerUploadTarget.current = { directory, session };
    explorerUploadInput.current?.click();
  };
  const uploadExplorerFile = async (file: File) => {
    const target = explorerUploadTarget.current;
    if (!target) return;
    setExplorerUploading(true);
    const path = target.session === null
      ? joinFilesystemPath(target.directory, file.name)
      : target.directory ? `${target.directory}/${file.name}` : file.name;
    const route = target.session === null
      ? `/api/filesystem?path=${encodeURIComponent(path)}`
      : `/api/files/${target.session}?path=${encodeURIComponent(path)}`;
    try {
      await api(route, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: file });
      if (selectedRef.current === target.session) {
        setExpanded((state) => new Set(state).add(target.directory));
        await loadDir(target.session, target.directory);
      }
    } catch (error) {
      alert((error as { error?: string })?.error ?? "upload failed");
    } finally {
      setExplorerUploading(false);
      explorerUploadTarget.current = null;
    }
  };
  const download = (path: string, session: string | null, mappingId?: string) => {
    if (mappingId !== undefined && mappingId !== previewMapping(session)) return;
    window.open(`${rawUrl(path, session)}&download=1`, "_blank", "noopener,noreferrer");
  };
  const insertPath = (path: string) => { const proj = sessions.find((s) => s.nickname === selected)?.projectDir; setText((t) => { const next = `${t ? t.replace(/\s*$/u, " ") : ""}${proj ? `${proj}/${path}` : path} `; writeDraft(key, next); return next; }); };
  const openFilesystemPath = (path: string) => { void loadDir(null, path.trim() || "~", true); };

  // Recursive file tree: folders expand in place (lazy-loaded); files open the preview popup; hover
  // reveals per-row actions (new file/folder in a dir; download / insert-path for a file).
  const renderDir = (path: string, depth: number): React.ReactNode => {
    const node = dirs[path];
    if (!node) return null;
    if ("error" in node) return <div className="hint" style={{ paddingLeft: 8 + depth * 14 }}>{node.error}</div>;
    if (!node.length) return <div className="hint" style={{ paddingLeft: 8 + depth * 14 }}>empty</div>;
    return node.map((e) => {
      const full = selected === null ? joinFilesystemPath(path, e.name) : path ? `${path}/${e.name}` : e.name;
      if (e.type === "dir") {
        const open = expanded.has(full);
        return <div key={full}>
          <div className="frow dir" style={{ paddingLeft: 6 + depth * 14 }} onClick={() => toggleDir(selected, full)}>
            <span className="tw">{open ? "▾" : "▸"}</span>📁 <span className="fname">{e.name}</span>
            <span className="actions" onClick={(ev) => ev.stopPropagation()}>
              <button title="Upload file" disabled={explorerUploading} onClick={() => chooseExplorerUpload(full, selected)}>⬆</button>
              {selected && <button title="New file" onClick={() => newEntry("mkfile", full)}>＋📄</button>}
              {selected && <button title="New folder" onClick={() => newEntry("mkdir", full)}>＋📁</button>}
            </span>
          </div>
          {open && renderDir(full, depth + 1)}
        </div>;
      }
      return <div key={full} className={`frow ${e.type}`} style={{ paddingLeft: 24 + depth * 14 }} onClick={() => e.type === "file" ? openPreview(full, selected) : undefined}>
        {e.type === "file" ? "📄" : "🔗"} <span className="fname">{e.name}</span>
        {e.type === "file" && <span className="actions" onClick={(ev) => ev.stopPropagation()}>
          <button title="Download" onClick={() => download(full, selected)}>⬇</button>
          <button title="Insert path into message" onClick={() => insertPath(full)}>↳</button>
        </span>}
      </div>;
    });
  };

  // Drag the message box's top edge to make it taller or shorter (persisted); a double-click
  // returns it to two rows. It grows upward, because the box sits at the bottom of the page.
  const startComposerResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = composerInputRef.current?.getBoundingClientRect().height ?? 56;
    let h = 0;
    const onMove = (ev: MouseEvent) => {
      h = Math.round(Math.max(44, Math.min(window.innerHeight * 0.7, startH + startY - ev.clientY)));
      setComposerHeight(h);
    };
    // A click that never moved leaves the box as it was, default height included.
    const onUp = () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); if (h > 0) localStorage.setItem("qiyan-composer-h", String(h)); };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };
  const resetComposerHeight = () => { setComposerHeight(0); localStorage.removeItem("qiyan-composer-h"); };

  // Drag the divider to resize the file panel (persisted).
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    let w = filesWidth;
    const onMove = (ev: MouseEvent) => { w = Math.max(180, Math.min(720, ev.clientX)); setFilesWidth(w); };
    const onUp = () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); localStorage.setItem("qiyan-files-w", String(w)); };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  // Git: repos are tracked MANUALLY (added from discovery / persisted per worker), refreshed manually.
  const loadRepoStatus = (session: string, repo: string) => {
    setRepoStatus((s) => ({ ...s, [repo]: "loading" }));
    void api<GitStatus | { error: string }>(`/api/git/status?session=${session}&repo=${encodeURIComponent(repo)}`)
      .then((r) => setRepoStatus((s) => ({ ...s, [repo]: r })))
      .catch((e) => setRepoStatus((s) => ({ ...s, [repo]: { error: (e as { error?: string })?.error ?? "unavailable" } })));
  };
  const saveRepos = (session: string, list: string[]) => { setTrackedRepos(list); localStorage.setItem(`qiyan-git:${session}`, JSON.stringify(list)); };
  const addRepo = (repo: string) => { if (!selected || trackedRepos.includes(repo)) return; saveRepos(selected, [...trackedRepos, repo]); loadRepoStatus(selected, repo); setDiscovered(null); };
  const removeRepo = (repo: string) => { if (!selected) return; saveRepos(selected, trackedRepos.filter((r) => r !== repo)); setRepoStatus((s) => { const n = { ...s }; delete n[repo]; return n; }); };
  const openDiscover = () => { if (!selected) return; void api<{ repos: string[] }>(`/api/git/discover?session=${selected}`).then((r) => setDiscovered(r.repos)).catch(() => setDiscovered([])); };
  const gitAct = async (op: "stage" | "unstage", repo: string, path: string) => {
    if (!selected) return;
    try { await api(`/api/git/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: selected, repo, path }) }); loadRepoStatus(selected, repo); }
    catch (e) { alert((e as { error?: string })?.error ?? "failed"); }
  };
  const commitRepo = async (repo: string) => {
    const msg = commitMsg[repo];
    if (!selected || !msg?.trim()) return;
    try { await api("/api/git/commit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: selected, repo, message: msg }) }); setCommitMsg((m) => ({ ...m, [repo]: "" })); loadRepoStatus(selected, repo); }
    catch (e) { alert((e as { error?: string })?.error ?? "commit failed"); }
  };
  const openDiff = (repo: string, path: string, staged: boolean) => {
    if (!selected) return;
    setPreview({ kind: "loading", title: `diff · ${path}` });
    void api<{ diff: string }>(`/api/git/diff?session=${selected}&repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}&staged=${staged ? "1" : "0"}`)
      .then((r) => setPreview({ kind: "text", title: `${staged ? "staged " : ""}diff · ${path}`, text: r.diff, truncated: false, lang: "diff" }))
      .catch((e) => setPreview({ kind: "error", title: path, error: (e as { error?: string })?.error ?? "diff failed" }));
  };
  const renderRepo = (repo: string): React.ReactNode => {
    const st = repoStatus[repo];
    const label = repo === "" ? "(workspace root)" : repo;
    const section = (title: string, files: string[], staged: boolean) => files.length ? (
      <div className="gsec" key={title}><div className="gsec-h">{title} · {files.length}</div>
        {files.map((f) => <div key={title + f} className="frow"><span className="fname" title="View diff" onClick={() => openDiff(repo, f, staged)}>{f}</span>
          <span className="actions">{staged ? <button title="Unstage" onClick={() => void gitAct("unstage", repo, f)}>−</button> : <button title="Stage" onClick={() => void gitAct("stage", repo, f)}>＋</button>}</span></div>)}
      </div>) : null;
    const branch = st && typeof st === "object" && "branch" in st ? ` · ${st.branch}${st.ahead ? ` ↑${st.ahead}` : ""}${st.behind ? ` ↓${st.behind}` : ""}` : "";
    return <div className="grepo" key={repo}>
      <div className="grepo-h">
        <span className="fname" title={label}>⎇ {label}{branch}</span>
        <span className="actions"><button title="Refresh" onClick={() => loadRepoStatus(selected!, repo)}>⟳</button><button title="Untrack" onClick={() => removeRepo(repo)}>✕</button></span>
      </div>
      {st === "loading" || st === undefined ? <div className="hint">loading…</div>
        : "error" in st ? <div className="hint">{st.error}</div>
        : <>
          {section("Staged", st.staged, true)}{section("Changes", st.changes, false)}{section("Untracked", st.untracked, false)}
          {!st.staged.length && !st.changes.length && !st.untracked.length && <div className="hint">clean</div>}
          <div className="commit">
            <textarea value={commitMsg[repo] ?? ""} onChange={(e) => setCommitMsg((m) => ({ ...m, [repo]: e.target.value }))} rows={2} placeholder="Commit message (staged)" />
            <button disabled={!st.staged.length || !(commitMsg[repo] ?? "").trim()} onClick={() => void commitRepo(repo)}>Commit · {st.staged.length}</button>
          </div>
        </>}
    </div>;
  };
  const renderGit = (): React.ReactNode => (
    <div className="tree">
      <div className="git-toolbar">
        <button className="ghost sm" onClick={openDiscover}>＋ Add repo</button>
        {trackedRepos.length > 0 && <button className="ghost sm" title="Refresh all" onClick={() => trackedRepos.forEach((r) => loadRepoStatus(selected!, r))}>⟳</button>}
      </div>
      {discovered !== null && <div className="discover">
        {discovered.filter((r) => !trackedRepos.includes(r)).length === 0 ? <div className="hint">{discovered.length ? "all discovered repos are tracked" : "no git repos found under this project"}</div>
          : discovered.filter((r) => !trackedRepos.includes(r)).map((r) => <div key={r} className="frow" onClick={() => addRepo(r)}>＋ {r === "" ? "(workspace root)" : r}</div>)}
        <div className="frow" onClick={() => setDiscovered(null)}>✕ close</div>
      </div>}
      {trackedRepos.length === 0 && discovered === null && <div className="hint">No repos tracked. Use “＋ Add repo” to track a git repo under this worker's project.</div>}
      {trackedRepos.map((r) => renderRepo(r))}
    </div>
  );

  // Open a mentioned file in the popup. The server resolves absolute paths directly and worker
  // relative paths under their project, so the client never guesses which root a path lives in.
  // `session` decides which host a path resolves against: the current worker tab, or (in the QiYan tab)
  // the relayed message's origin worker — so a REMOTE worker's path streams from its host.
  const openMentioned = useCallback((mention: string, session: string | null) =>
    openPreview(decodeURIComponent(mention.replace(MENTION, "")).replace(/:\d+(?::\d+)?$/, "").replace(/^\.\//, ""), session), [openPreview]);

  // `baseDir` is the directory of the document being rendered, so its relative references
  // resolve the way its author wrote them. Chat messages belong to no file and pass none,
  // which leaves them resolving against the session's project root as they always have.
  // Identity matters as much as content here: MarkdownBody is memoised on it, so rebuilding
  // this object every render would defeat the memo and re-parse every message anyway. Safe to
  // cache indefinitely because the only things it closes over -- openPreview and openMentioned
  // -- are themselves stable.
  const mdComponentCache = useRef(new Map<string, Record<string, unknown>>());
  const mdComponentsFor = useCallback((session: string | null, baseDir = "") => {
    const key = `${session ?? ""}\u0000${previewMapping(session)}\u0000${baseDir}`;
    const cached = mdComponentCache.current.get(key);
    if (cached) return cached;
    const built = ({
    a: (props: any) => {
      const href = typeof props.href === "string" ? props.href : "";
      if (href.startsWith(MENTION)) return <button className="file-link" onClick={() => openMentioned(href, session)}>{props.children}</button>;
      // A plain markdown link to a local file → open the preview, not navigate to the SPA fallback.
      if (isLocalHref(href)) return <button className="file-link" onClick={() => openMentioned(MENTION + encodeURIComponent(resolveMarkdownRef(baseDir, href)), session)}>{props.children}</button>;
      return <a {...props} target="_blank" rel="noreferrer" />;
    },
    // A local image src is a path on the worker's host, not a URL this origin can serve: left
    // alone the browser resolves it against the SPA and gets the chat page back, so every
    // figure in a document rendered as a broken image. Point it at the same raw-file route the
    // image preview already streams from, which reaches local and remote sessions alike.
    img: (props: any) => {
      const src = typeof props.src === "string" ? props.src : "";
      if (!isLocalHref(src)) return <img {...props} className="md-img" loading="lazy" />;
      const path = resolveMarkdownRef(baseDir, src);
      return <img {...props} className="md-img" loading="lazy" src={rawUrl(path, session)}
        title={props.title ?? path} onClick={() => openPreview(path, session)} />;
    },
    });
    mdComponentCache.current.set(key, built);
    return built;
  }, [openMentioned, openPreview, previewMapping, rawUrl]);

  return (
    <div className="app">
      <style>{STYLES}</style>
      <header className="topbar">
        <img className="brand" src={QIYAN_LOGO} alt="QiYan" width={32} height={32} />
        <nav className="tabs" onWheel={(e) => { if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY; }}>
          {(() => {
            const status = assistantSession ? workerStatus(assistantSession) : { label: "unavailable" as const, tone: "unavailable" as const };
            return <button className={`tab ${selected === null ? "on" : ""}`} onClick={() => setSelected(null)} title={`codex · ${status.label}`}>
              <span className={`dot ${status.tone}`} />
              <span className="tab-copy"><span className="tab-name">QiYan</span><span className="tab-status">{status.label}</span></span>
            </button>;
          })()}
          {sessions.map((s) => {
            const status = workerStatus(s);
            return <button key={s.nickname} className={`tab ${selected === s.nickname ? "on" : ""}`} onClick={() => setSelected(s.nickname)} title={`${s.provider} · ${status.label}${s.goal ? " · goal:" + s.goal.status : ""}`}>
              <span className={`dot ${status.tone}`} />
              <span className="tab-copy"><span className="tab-name">{s.nickname}</span><span className="tab-status">{status.label}</span></span>
            </button>;
          })}
        </nav>
        <div className="right">
          <span className={`live ${live ? "on" : ""}`}>{live ? "live" : "offline"}</span>
          <LinkedDevices />
          <button className="ghost" onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? "☀" : "☾"}</button>
        </div>
      </header>

      <div className="body">
        {!explorerOpen && <aside className="files-rail">
          {/* No `aria-controls`: the panel it would name is not in the DOM while collapsed, and an
              IDREF that resolves to nothing is an ARIA validity error. `aria-expanded` is enough. */}
          <button className="ghost sm" title="Show sidebar (files and git)" aria-label="Show sidebar"
            aria-expanded={false} onClick={() => setExplorerOpenPersisted(true)}>📁</button>
        </aside>}
        {explorerOpen && <aside className="files" id="qiyan-sidebar" style={{ width: filesWidth }}>
          <div className="files-head">
            {/* Outside `.tabs2`: that selector is more specific than `.ghost`, so a button placed
                inside it renders as a third tab rather than as the control it is. */}
            <button className="ghost sm" title="Hide sidebar" aria-label="Hide sidebar" aria-expanded
              aria-controls="qiyan-sidebar" onClick={() => setExplorerOpenPersisted(false)}>◀</button>
            <span className="tabs2">
              <button className={sidebarTab === "files" ? "on" : ""} onClick={() => setSidebarTab("files")}>Files</button>
              <button className={sidebarTab === "git" ? "on" : ""} disabled={selected === null} onClick={() => setSidebarTab("git")}>Git</button>
            </span>
            {sidebarTab === "files" && <span className="head-actions">
              <input ref={explorerUploadInput} type="file" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadExplorerFile(file); event.target.value = ""; }} />
              <button className="ghost sm" title="Upload file" disabled={explorerUploading} onClick={() => chooseExplorerUpload(selected === null ? filesystemRoot : "", selected)}>{explorerUploading ? "…" : "⬆"}</button>
              {selected && <button className="ghost sm" title="New file at root" onClick={() => newEntry("mkfile", "")}>＋📄</button>}
              {selected && <button className="ghost sm" title="New folder at root" onClick={() => newEntry("mkdir", "")}>＋📁</button>}
              {selected && <button className="ghost sm" title="Refresh (no live watcher)" onClick={() => { [...new Set(["", ...Object.keys(dirs)])].forEach((p) => void loadDir(selected, p)); void loadSessions(); }}>⟳</button>}
            </span>}
          </div>
          {selected === null && <form className="filesystem-nav" onSubmit={(event) => { event.preventDefault(); openFilesystemPath(filesystemPath); }}>
            <button type="button" className="ghost sm" title="Parent folder" onClick={() => openFilesystemPath(parentFilesystemPath(filesystemRoot))}>↑</button>
            <input value={filesystemPath} onChange={(event) => setFilesystemPath(event.target.value)} placeholder="~/ or absolute path" aria-label="Filesystem path" />
            <button type="submit" className="ghost sm">Go</button>
            <button type="button" className="ghost sm" title="Refresh" onClick={() => openFilesystemPath(filesystemRoot)}>⟳</button>
          </form>}
          {sidebarTab === "files" ? <div className="tree">{renderDir(selected === null ? filesystemRoot : "", 0)}</div> : renderGit()}
        </aside>}
        {explorerOpen && <div className="resizer" onMouseDown={startResize} title="Drag to resize" />}

        <main className="chat">
          <div className="log" ref={logRef} onScroll={onScroll}>
            {(hasOlder[key] || visible < shown.length) && <button type="button" className="older" disabled={loadingOlder} onClick={requestOlder}>{loadingOlder ? "loading…" : "load older messages"}</button>}
            {shown.length === 0 && <div className="empty">{selected === null ? "Message QiYan — replies appear here." : `Message ${selected} — its replies appear here.`}</div>}
            {rendered.map((m, i) => {
              const presentation = selected === null ? assistantMessagePresentation(m) : null;
              const relayWorker = presentation?.className === "worker-relay" ? m.worker : undefined;
              const open = m.turnId !== undefined && m.turnId in traces;
              const trace = open ? traces[m.turnId!]! : undefined;
              const rowKey = m.id ?? `${m.at ?? m.completedAt}-${i}`;
              const rendersMarkdown = m.role !== "you" && m.role !== "event";
              const showSource = rendersMarkdown && sourceRows.has(rowKey);
              return <div key={rowKey} className={`msg ${m.role === "you" || m.role === "event" ? m.role : presentation?.className ?? ""}`}
                onDoubleClick={relayWorker ? () => targetWorkerFromRelay(relayWorker) : undefined}>
                <div className="when">{m.role === "you"
                  ? m.optimistic ? liveWorker?.provider === "cursor" ? "you · Waiting for Cursor" : "you · Waiting for worker" : "you"
                  : m.role === "event"
                  // Neither you nor the worker wrote this: its harness raised the prompt itself.
                  ? `notice · ${m.completedAt ? new Date(m.completedAt).toLocaleString() : ""}`
                  : m.role === "assistant"
                  ? relayWorker
                    ? <button type="button" className="worker-mention" title={`Message @${relayWorker}`} onClick={() => targetWorkerFromRelay(relayWorker)} onDoubleClick={(event) => event.stopPropagation()}>{presentation?.label ?? `Worker · ${relayWorker}`}</button>
                    : presentation?.label ?? "QiYan"
                  : `${m.completedAt ? new Date(m.completedAt).toLocaleString() : ""} · ${m.terminalStatus ?? ""}`}
                  <span className="msg-actions">{rendersMarkdown && <button type="button" className="msg-action" aria-pressed={showSource}
                    title={showSource ? "Show the rendered message" : "Show the markdown source, to select any part of it"}
                    onClick={() => toggleSource(rowKey)}>{showSource ? "rendered" : "source"}</button>}
                  <CopySource body={m.body} /></span></div>
                {/* Your own messages render exactly as you wrote them. Markdown is what strips
                    indentation -- CommonMark drops leading whitespace on a continuation line
                    before any renderer sees it -- so a pasted config came out flush left. As
                    plain text the spaces are real spaces, which also means copying one back out
                    gives something you can paste into a terminal. Replies keep markdown. */}
                {!rendersMarkdown || showSource
                  ? <div className="verbatim">{m.body}</div>
                  : <div className="md"><MarkdownBody body={m.body} components={mdComponentsFor(selected ?? m.origin ?? null)} plugins={REMARK_CHAT_PLUGINS} /></div>}
                {/* The turn's reasoning, on the LAST row of the turn -- where the answer ends
                    is where you look back from. Collapsed by default and fetched only when
                    opened: the provider's store holds it permanently, so nothing here is a
                    second copy and a panel load pays nothing for a trace nobody opened. */}
                {/* The last row OF THIS TURN, found by looking past rows that belong to no turn
                    at all: ephemeral exec and error cards are merged into this list by
                    timestamp and carry no `turnId`, so comparing against the immediate
                    neighbour put a second toggle on a turn one of them landed inside. */}
                {tracesEnabled && m.role !== "you" && m.role !== "event" && m.turnId
                  && m.turnId !== rendered.slice(i + 1).find((next) => next.turnId)?.turnId
                  && <div className="trace">
                    <button type="button" className="trace-toggle" onClick={() => toggleTrace(m.turnId!)}>
                      {open ? "▼" : "▸"} Trace{Array.isArray(trace) ? ` (${trace.length})` : ""}
                    </button>
                    {open && trace !== undefined && (trace === null
                      ? <div className="trace-empty">loading…</div>
                      : !Array.isArray(trace)
                        ? <div className="trace-empty">{trace.error}</div>
                        : trace.length === 0
                          ? <div className="trace-empty">this turn recorded no reasoning</div>
                          : <div className="trace-entries">{trace.map((entry, at) => <div className="trace-entry" key={at}>
                            <span className="trace-at">{entry.atMs ? new Date(entry.atMs).toLocaleTimeString() : ""}</span>
                            <span className="trace-text">{plainStatusText(entry.text)}</span>
                          </div>)}</div>)}
                  </div>}
              </div>;
            })}
          </div>
          {/* What the worker is doing right now, above the task counts and below the
              conversation. One line that the next update overwrites: it is a status, not a
              message, so it never joins the transcript and nothing stores it. */}
          {liveActivity && <div className="status-row" aria-label={`${selected} current activity`} aria-live="polite"
            title={liveActivity.text}>
            <span className="tasks-spinner" aria-hidden="true" />
            <span className="status-text">{plainStatusText(liveActivity.text)}</span>
            <span className="status-age">{describeAge(liveActivity.atMs, statusNow)}</span>
          </div>}
          {workerTasks && <TaskStatus key={liveWorker?.requestId} tasks={workerTasks} />}
          {workerSchedule && <div className="tasks-row schedule-row" aria-label={`${selected} scheduled prompts`} aria-live="polite">
            <span className="schedule-dot" aria-hidden="true" />
            <span className="tasks-label">{describeSchedule(workerSchedule, statusNow)}</span>
          </div>}
          {goal && <div className="goal-row" aria-label={`${selected} goal`} aria-live="polite">
            <div className="goal-meta"><span className="goal-label">Goal</span><span className="goal-status" data-status={goal.status}>{formatGoalStatus(goal.status)}</span></div>
            <div className="goal-objective">{goal.objective}</div>
          </div>}
          <div className={`composer${dropping ? " dropping" : ""}`} onDragOver={onComposerDragOver} onDragLeave={onComposerDragLeave} onDrop={onComposerDrop}>
            <div className="composer-resizer" onMouseDown={startComposerResize} onDoubleClick={resetComposerHeight} title="Drag to resize; double-click to reset" />
            {slashSuggestions.length > 0 && <div className="suggest command-suggest" role="listbox" aria-label="Command suggestions">
              {slashSuggestions.map((suggestion, i) => <div key={suggestion.id} role="option" aria-selected={i === sugIdx % suggestionCount} className={`srow command-row ${i === sugIdx % suggestionCount ? "on" : ""}`} onMouseDown={(e) => { e.preventDefault(); pickCommandSuggestion(suggestion); }}>
                <span className="command-label">{suggestion.label}</span><span className="command-description">{suggestion.description}</span>
              </div>)}
            </div>}
            {slashSuggestions.length === 0 && mentionSuggestions.length > 0 && <div className="suggest" role="listbox" aria-label="Worker suggestions">{mentionSuggestions.map((n, i) => <div key={n} role="option" aria-selected={i === sugIdx % suggestionCount} className={`srow ${i === sugIdx % suggestionCount ? "on" : ""}`} onMouseDown={(e) => { e.preventDefault(); pickMentionSuggestion(n); }}>@{n}</div>)}</div>}
            <input ref={fileInput} type="file" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadFile(f); e.target.value = ""; }} />
            <button className="ghost" title="Send a file (its path is appended); you can also paste or drop files into the box" disabled={uploading} onClick={() => fileInput.current?.click()}>{uploading ? "…" : "📎"}</button>
            <textarea ref={composerInputRef} value={text} onChange={(e) => onText(e.target.value)} onKeyDown={onKey} onPaste={onComposerPaste} rows={2}
              style={composerHeight > 0 ? { height: Math.max(44, Math.min(composerHeight, window.innerHeight * 0.7)) } : undefined}
              placeholder={selected === null ? "Message QiYan… (type / for commands; @worker to direct-message)" : `Message ${selected}… (type / for commands)`} />
            {/* Only for a worker, and only while it is doing something. Interrupting aborts the
                RUNNING work -- typically a long tool call -- while anything already queued
                survives and runs next, so this is the way to get past a worker that is blocked
                for minutes inside one command. Disabled mid-flight so one press is one
                interrupt. */}
            {selected !== null && workerBusy && <button className="stop" title="Stop what this worker is doing now (queued messages still run)"
              disabled={stopping} onClick={() => void stopWorker()}>{stopping ? "…" : "Stop"}</button>}
            <button onClick={() => void send()}>Send</button>
          </div>
          {selectedSession && <div className="worker-context" aria-label={`${selectedSession.nickname} session context`}>
            <span>{selectedSession.provider}</span>
            {optionCells(selectedSession).map((cell) => (
              <span key={cell.name}>{cell.label} <strong>{cell.value}</strong></span>
            ))}
            <span>cwd <strong>{selectedSession.projectDir}</strong></span>
            <span>host <strong>{selectedSession.host}</strong></span>
          </div>}
        </main>
      </div>

      {preview && (() => {
        const isMd = preview.kind === "text" && /\.(md|markdown|mdx)$/i.test(preview.title);
        return (
          <div className="modal" onClick={() => setPreview(null)}>
            <div className="sheet" onClick={(e) => e.stopPropagation()}>
              <div className="sheet-head"><span>{preview.title}</span>
                <div className="head-actions">
                  {isMd && <button className="ghost sm" onClick={() => setSrcMode((s) => !s)}>{srcMode ? "Preview" : "Source"}</button>}
                  {preview.path !== undefined
                    && <button className="ghost sm" title="Download" onClick={() => download(preview.path!, preview.session ?? null, preview.mappingId)}>Download</button>}
                  <button className="ghost" onClick={() => setPreview(null)}>✕</button>
                </div>
              </div>
              <div className="sheet-body">
                {preview.kind === "image" ? <img className="preview-img" src={preview.url} alt={preview.title} />
                  : preview.kind === "loading" ? <div className="hint">loading…</div>
                  : preview.kind === "error" ? <div className="hint">{preview.error}</div>
                  : isMd && !srcMode ? <div className="md"><MarkdownBody body={preview.text} components={mdComponentsFor(preview.session ?? null, markdownBaseDir(preview.path ?? preview.title))} />{preview.truncated ? <div className="hint">… [truncated]</div> : null}</div>
                  : <><CodeView text={preview.text} title={preview.title} lang={preview.lang} />{preview.truncated ? <div className="hint">… [truncated]</div> : null}</>}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
