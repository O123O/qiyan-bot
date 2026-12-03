import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("renders the same compact model and effort context for QiYan and workers below the composer", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  const styles = await readFile(new URL("../../webui-client/src/styles.ts", import.meta.url), "utf8");
  const composer = source.indexOf('<div className="composer">');
  const context = source.indexOf('{selectedSession && <div className="worker-context"');
  assert.notEqual(context, -1, "selected worker context is rendered");
  assert.ok(composer < context, "worker context follows the composer");
  assert.match(source, /selected === null \? assistantSession : sessions\.find/u, "QiYan selects its own session metadata");
  for (const field of ["provider", "projectDir", "host"]) assert.match(source, new RegExp(`selectedSession\\.${field}`, "u"));
  // Model, effort and context length come through one builder now, because which of them exist
  // depends on the session's CURRENT model: a model with no effort dial shows no effort row.
  assert.match(source, /optionCells\(selectedSession\)/u, "the strip is built from the session's declared options");
  assert.match(source, /const OPTION_ORDER = \["model", "effort", "context_len"\]/u, "a fixed order, so the strip does not reshuffle between providers");
  // "default" asserted a value QiYan cannot read: the providers apply their defaults server-side
  // and report nothing back. An unset option says so; one never refreshed says "unknown".
  assert.doesNotMatch(source, /selectedSession\.(model|effort) \?\? "default"/u);
  assert.match(source, /"not set"/u);
  assert.match(source, /"unknown"/u);
  assert.match(styles, /\.worker-context \{[^}]*font-size:11px/u);

  const shipped = await readFile(new URL("../../assets/webui/index.html", import.meta.url), "utf8");
  assert.match(shipped, /worker-context/u, "the shipped client contains the worker context footer");
});
