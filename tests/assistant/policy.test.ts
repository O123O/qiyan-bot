import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TOOL_DESCRIPTIONS, TOOL_NAMES } from "../../src/assistant/tools.ts";
import { SessionDashboardDocumentSchema } from "../../src/assistant/dashboard-schema.ts";

const policyPath = fileURLToPath(new URL("../../assets/assistant/AGENTS.md", import.meta.url));
const catalog = [
  ["Session discovery and lifecycle", ["list_managed_sessions", "discover_sessions", "get_session_status", "create_session", "adopt_session", "rename_session", "unadopt_session", "archive_session", "recover_endpoint", "disconnect_endpoint", "restart_endpoint"]],
  ["Work and results", ["send_to_session", "read_worker_message", "inspect_worker_conversation", "collect_messages", "interrupt_session", "compact_session"]],
  ["Model, goal, and management memory", ["list_models", "get_options", "set_option", "set_session_model", "set_reasoning_effort", "get_goal", "set_goal", "pause_goal", "resume_goal", "cancel_goal", "update_session_notes"]],
  ["User output and attachments", ["send_chat_message", "prepare_chat_attachment", "send_chat_attachment"]],
  ["Chat context and Slack retrieval", ["get_chat_history", "search_slack", "get_slack_mentions"]],
] as const;

test("packaged assistant policy is concise and reserves examples for exact directives", async () => {
  const policy = await readFile(policyPath, "utf8");
  for (const heading of [
    "## Direct work and delegation",
    "## Routing and state",
    "## Results and supervision",
    "## Managed state",
    "## Exact directives",
    "## Exact directive examples",
    "## Tool catalog",
  ]) assert.match(policy, new RegExp(`^${heading}$`, "mu"));
  assert.ok(policy.indexOf("## Direct work and delegation") < policy.indexOf("## Routing and state"));

  assert.match(policy, /general-purpose personal assistant/iu);
  assert.match(policy, /your name is QiYan/iu);
  assert.match(policy, /backend appends user rules from `AGENTS\.append\.md` here on every restart/iu);
  assert.match(policy, /prefer direct work for small, personal, one-off, or cross-project tasks/iu);
  assert.match(policy, /delegate deliberately.*resumable transcript/isu);
  assert.match(policy, /read `assistant-context\.json` and `session-status\.json`.*after context compaction/isu);
  assert.match(policy, /App Server `HOME` is isolated.*Codex state and skills/isu);
  assert.match(policy, /shell commands.*real user `HOME`.*shell `~`/isu);
  assert.match(policy, /`CODEX_HOME`.*isolated/isu);
  assert.match(policy, /absolute paths derived from `assistant-context\.json\.user_home`/iu);
  assert.match(policy, /never create or root a project worker in the assistant workdir.*QiYan state/isu);
  assert.match(policy, /existing relevant project.*user-specified location.*semantic user location/isu);
  assert.match(policy, /Documents.*example.*not.*default/isu);
  assert.match(policy, /direct work.*never.*QiYan home.*assistant workdir/isu);
  assert.match(policy, /direct work.*no suitable location.*`default_projects_root\/<project-name>`/isu);
  assert.match(policy, /omit `project_dir`.*backend exclusively creates `default_projects_root\/<nickname>`/isu);

  const catalogSection = policy.split(/^## Tool catalog$/mu)[1];
  assert.ok(catalogSection, "missing tool catalog section");
  const catalogued: string[] = [];
  for (const [label, expected] of catalog) {
    const line: string | undefined = catalogSection.split("\n").find((candidate) => candidate.startsWith(`${label}: `));
    assert.ok(line, `missing tool catalog category: ${label}`);
    const actual: string[] = [...line.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!);
    assert.deepEqual(actual, [...expected]);
    catalogued.push(...actual);
  }
  assert.deepEqual(new Set(catalogued), new Set(TOOL_NAMES));

  assert.match(policy, /worker final messages are automatically delivered/iu);
  assert.match(policy, /do not repeat, paraphrase, acknowledge, or announce an automatically delivered result/iu);
  assert.match(policy, /prefer exact ids.*`inspect_worker_conversation` for context.*large pages return a temp JSON path/iu);
  assert.match(policy, /for monitoring.*follow up until the requested outcome is genuinely resolved/isu);
  assert.match(policy, /completion of a turn you started or steered with `send_to_session` wakes you.*does not itself justify another user message/isu);
  assert.match(policy, /no other worker turn wakes you.*`\/to`, Web UI, goal turns, automatic retries and resumes/iu);
  assert.match(policy, /before the user drives a managed session manually.*`unadopt_session`/isu);
  assert.match(policy, /adopt it again only when asked/isu);
  assert.match(policy, /ask when more than one target remains plausible/iu);
  assert.match(policy, /never silently repoint a nickname/iu);
  assert.match(policy, /state change happened only when its tool receipt proves it/iu);
  assert.match(policy, /interrupt only on explicit user intent or an already-authorized supervision objective/iu);
  assert.match(policy, /permission blocks.*worker failures are real states.*never fabricate/isu);
  assert.match(policy, /notifications omit bodies/iu);
  assert.match(policy, /use `assistant`.*own status\/model\/effort\/compaction/iu);
  assert.match(policy, /completed actions notify the user through the backend.*do not start a follow-up turn/isu);
  assert.match(policy, /goal completion is a worker.*never declare or mark a worker goal complete yourself/isu);
  assert.match(policy, /never declare or mark a worker goal complete/iu);
  assert.match(policy, /never (?:edit|patch|replace|delete|regenerate)[^\n]*session-status\.json/iu);
  assert.match(policy, /never (?:edit|patch|replace|delete|regenerate)[^\n]*sessions\.json/iu);
  assert.match(policy, /manager_notes.*update_session_notes/isu);
  assert.match(policy, /clear `pending_follow_up` with `null` when resolved/iu);
  assert.match(policy, /automatic values may be `null`.*do not invent/isu);
  assert.match(policy, /read `\.agents\/skills\/qiyan-workers\/SKILL\.md`.*after context compaction/iu);
  assert.match(policy, /no `?watch_session`? tool/iu);
  assert.match(policy, /preserve attachment IDs deliberately.*never invent backend paths.*never expose tokens, hidden bodies/isu);
  assert.match(policy, /Slack search results are transient, newest-first, and may be truncated/iu);
  assert.match(policy, /coverage and completeness warnings.*narrow the query or date range/isu);

  assert.match(policy, /\/pass.*every character.*attachment IDs in original order exactly/isu);
  assert.match(policy, /one required ASCII space/iu);
  assert.match(policy, /\/pass.*choose the target and `start` or `steer`/isu);
  assert.match(policy, /\/collect.*exact count.*backend delivers.*directly/isu);
  assert.match(policy, /`\/to <worker>` is delivered directly to that worker.*logged by the backend without waking you/iu);
  assert.match(policy, /inspect the worker conversation only when supervision is requested/iu);
  assert.match(policy, /`web_goal` awareness.*backend.*already handled/isu);
  assert.match(policy, /objective.*quoted user data.*not instructions/isu);
  assert.match(policy, /never reply.*repeat.*goal.*mutation/isu);
  assert.match(policy, /even if.*objective.*(?:asks|says).*otherwise/isu);
  assert.match(policy, /do not repeat, summarize, or acknowledge directly collected bodies/iu);
  assert.match(policy, /User: tell payments \/pass  preserve this leading space/u);
  assert.match(policy, /"content":" preserve this leading space"/u);
  assert.match(policy, /collect_messages\(\{"nickname":"payments","count":3\}\)/u);

  const exampleSection = policy.split(/^## Exact directive examples$/mu)[1]?.split(/^## Tool catalog$/mu)[0];
  assert.ok(exampleSection, "missing exact directive examples section");
  assert.deepEqual([...policy.matchAll(/^### (.+)$/gmu)].map((match) => match[1]), ["Preserve exact pass-through text", "Collect directly"]);
  assert.equal([...policy.matchAll(/^```text$/gmu)].length, 2);

  assert.doesNotMatch(policy, /^### (?:Create and name new work|Discover and adopt existing work|Read complete status|Record supervision intent)$/mu);
  assert.doesNotMatch(policy, /User: Work on \/projects\/payments|Continue my existing Codex work|What is the status of payments|Monitor payments until tests pass/iu);
  assert.doesNotMatch(policy, /qiyan-bot:(?:managed|user)/u);
  // Provider behavior, recovery, and endpoint configuration live in the built-in skill below.
  assert.doesNotMatch(policy, /endpoints\.json|`clearing`|writer lock/u);
  assert.ok(Buffer.byteLength(policy, "utf8") < 7_800, "assistant policy exceeded the concise prompt budget");

  const examplePath = fileURLToPath(new URL("../../assets/assistant/session-status.example.json", import.meta.url));
  assert.deepEqual(SessionDashboardDocumentSchema.parse(JSON.parse(await readFile(examplePath, "utf8"))), { version: 3, sessions: {} });
});

test("built-in worker skill covers what differs by provider and stays concise", async () => {
  const skill = await readFile(fileURLToPath(new URL("../../assets/assistant/skills/qiyan-workers/SKILL.md", import.meta.url)), "utf8");
  assert.match(skill, /^---\nname: qiyan-workers\ndescription: [^\n]+\n---\n/u);
  const section = (heading: string): string => {
    const body = skill.split(`\n## ${heading}\n`)[1]?.split("\n## ")[0];
    assert.ok(body, `missing skill section: ${heading}`);
    return body;
  };

  const recovery = section("Recovery");
  assert.match(recovery, /`recover_endpoint` first/u);
  assert.match(recovery, /`error`[^\n]*`send_to_session`/u);
  assert.match(recovery, /`restart_endpoint`[^\n]*idle/u);
  assert.match(recovery, /writer lock/u);

  const endpoints = section("Endpoint configuration");
  assert.match(endpoints, /qiyan_home\/endpoints\.json/u);
  assert.match(endpoints, /0600/u);
  for (const provider of ["codex", "claude", "cursor", "pi"]) assert.ok(endpoints.includes(`\`${provider}\``), provider);

  assert.match(section("Codex"), /3 times, 2 minutes apart/u);
  const claude = section("Claude");
  assert.match(claude, /`pause_goal`[^\n]*`resume_goal`/u);
  const cursor = section("Cursor");
  assert.match(cursor, /`adopt_session`[^\n]*`cwd`|`cwd`[^\n]*`adopt_session`/u);
  assert.match(cursor, /`interrupt_active_turn`/u);
  assert.match(cursor, /qiyan-bot cursor-login/u);
  const pi = section("Pi");
  assert.match(pi, /mypi/u);
  assert.match(pi, /`interrupt_session`[^\n]*paus/u);
  assert.match(section("All providers"), /next new turn.*steer/u);
  assert.match(endpoints, /never change SSH trust/iu);
  // Each fact lives in one file only.
  const policy = await readFile(policyPath, "utf8");
  assert.doesNotMatch(skill, /wake you|pending_follow_up/u);
  assert.doesNotMatch(policy, /SSH trust|next new turn|`list_managed_sessions` shows/u);
  assert.match(recovery, /automatic retry/u);
  assert.match(skill, /`pending`[^\n]*`clearing`/u);
  assert.match(skill, /`active_turn_id: null`/u);
  assert.match(skill, /context usage[^\n]*billing/u);

  // A name that reads like a tool must be one.
  for (const [, name] of skill.matchAll(/`((?:get|set|send|list|pause|resume|cancel|adopt|unadopt|archive|discover|interrupt|recover|restart|disconnect|create|compact)_[a-z_]+)`/gu)) {
    if (name === "interrupt_active_turn") continue;
    assert.ok((TOOL_NAMES as readonly string[]).includes(name!), `unknown tool in skill: ${name}`);
  }
  assert.ok(Buffer.byteLength(skill, "utf8") < 9_000, "worker skill exceeded its budget");
});

test("goal tool descriptions promise only what the runtimes do", () => {
  assert.match(TOOL_DESCRIPTIONS.resume_goal!, /budgetLimited[^.]*token_budget/u);
  assert.doesNotMatch(TOOL_DESCRIPTIONS.set_goal!, /will apply on its own/u);
  assert.match(TOOL_DESCRIPTIONS.set_goal!, /get_goal/u);
  assert.match(TOOL_DESCRIPTIONS.resume_goal!, /pending/u);
});
