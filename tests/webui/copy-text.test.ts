import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { copyText } from "../../webui-client/src/copy-text.ts";

// A minimal document: what copyText touches, recording what reached the clipboard.
function fakeDocument(options: { secure: boolean; clipboard?: (text: string) => Promise<void>; execCommand?: boolean }) {
  const copied: string[] = [];
  const appended: Array<{ value: string; removed: boolean }> = [];
  let selected: { value: string } | undefined;
  const doc = {
    defaultView: {
      isSecureContext: options.secure,
      navigator: { clipboard: options.clipboard ? { writeText: options.clipboard } : undefined },
    },
    createElement: () => {
      const area = { value: "", style: {}, removed: false, setAttribute() {}, select() { selected = area; }, remove() { area.removed = true; } };
      return area;
    },
    body: { appendChild: (area: { value: string; removed: boolean }) => { appended.push(area); } },
    execCommand: (command: string) => {
      if (command !== "copy" || options.execCommand === false || !selected) return false;
      copied.push(selected.value);
      return true;
    },
  };
  return { doc: doc as unknown as Document, copied, appended };
}

test("copies the exact source through the Clipboard API in a secure context", async () => {
  const written: string[] = [];
  const { doc, appended } = fakeDocument({ secure: true, clipboard: async (text) => { written.push(text); } });
  const source = "See [the docs](https://example.com/a) and\n\n```sh\n  indented\n```";
  assert.equal(await copyText(source, doc), true);
  assert.deepEqual(written, [source]);
  assert.equal(appended.length, 0);
});

test("falls back to a hidden textarea over plain http, and removes it", async () => {
  const { doc, copied, appended } = fakeDocument({ secure: false, clipboard: async () => { throw new Error("must not be used"); } });
  assert.equal(await copyText("[x](y)", doc), true);
  assert.deepEqual(copied, ["[x](y)"]);
  assert.equal(appended[0]?.removed, true);
});

test("a denied clipboard falls back, and a failed fallback reports failure", async () => {
  const denied = fakeDocument({ secure: true, clipboard: async () => { throw new Error("denied"); } });
  assert.equal(await copyText("text", denied.doc), true);
  assert.deepEqual(denied.copied, ["text"]);
  const broken = fakeDocument({ secure: false, execCommand: false });
  assert.equal(await copyText("text", broken.doc), false);
});

test("each rendered reply can be copied as, or switched to, its markdown source", async () => {
  const source = await readFile(new URL("../../webui-client/src/App.tsx", import.meta.url), "utf8");
  assert.match(source, /<CopySource body=\{m\.body\} \/>/u, "copy takes the message body, not the rendered text");
  assert.match(source, /!rendersMarkdown \|\| showSource\s*\? <div className="verbatim">\{m\.body\}<\/div>/u, "source view is the body verbatim");
});
