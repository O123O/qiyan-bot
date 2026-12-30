import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { remoteBrowse, remoteCreateEntry, remoteDiscover, remoteGitDiff, remoteGitStage, remoteGitStatus, remoteReadStream, remoteRunCommand, remoteUploadFile, type RemoteDeps } from "../../src/webui/web-remote.ts";

const run = promisify(execFile);

// A fake `ssh` that runs the generated REMOTE command locally, so the actual confinement/quoting
// scripts execute on localhost — this exercises the security-critical logic end-to-end without a host.
async function deps(): Promise<RemoteDeps> {
  const dir = await mkdtemp(join(tmpdir(), "qiyan-fakessh-"));
  const ssh = join(dir, "ssh");
  await writeFile(ssh, `#!/bin/bash
if [ "$1" = "-G" ]; then printf 'hostname localhost\\nuser u\\nport 22\\ncontrolmaster no\\n'; exit 0; fi
case " $* " in *" -T "*) : ;; *) exit 98 ;; esac
cmd="\${@: -1}"        # last arg is the remote command string (exec bash -c '<script>')
exec bash -c "$cmd"
`, { mode: 0o755 });
  return { sshBinary: ssh, sshRuntimeRoot: await mkdtemp(join(tmpdir(), "qiyan-sshrt-")) };
}

async function collect(child: { stdout: NodeJS.ReadableStream; on: (e: string, cb: (c?: unknown) => void) => void }): Promise<{ text: string; code: number | null }> {
  return new Promise((resolve) => {
    let text = "";
    child.stdout.on("data", (b: unknown) => { text += String(b); });
    (child as { on: (e: string, cb: (c: number | null) => void) => void }).on("close", (code) => resolve({ text, code }));
  });
}

async function assertProcessStopped(pid: number, startTime: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    let statLine: string;
    try { statLine = await readFile(`/proc/${pid}/stat`, "utf8"); }
    catch (error) {
      // ESRCH as well as ENOENT: a process that exits DURING the read answers ESRCH rather than
      // ENOENT, and both mean the one thing this function is asserting — it is gone.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return;
      throw error;
    }
    const fields = statLine.slice(statLine.lastIndexOf(") ") + 2).split(" ");
    if (fields[19] !== startTime || fields[0] === "Z") return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`process ${pid} remained live after remote command cleanup`);
}

test("remoteBrowse lists a confined dir and rejects escapes", async () => {
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-rroot-"));
  await mkdir(join(root, "sub")); await writeFile(join(root, "a.txt"), "x");
  const r = await remoteBrowse(d, "testhost", root, "");
  assert.ok("kind" in r && r.kind === "dir");
  assert.deepEqual(r.entries.map((e) => `${e.type}:${e.name}`).sort(), ["dir:sub", "file:a.txt"]);
  assert.ok("error" in (await remoteBrowse(d, "testhost", root, "../..")));       // traversal
  assert.ok("error" in (await remoteBrowse(d, "testhost", root, "/etc")));        // absolute-ish (root//etc)
});

test("remoteReadStream streams any readable file (unconfined preview) and keeps paths literal vs injection", async () => {
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-rread-"));
  await writeFile(join(root, "report.md"), "# hi\nbody\n");
  const ok = await collect(await remoteReadStream(d, "testhost", root, "report.md"));
  assert.equal(ok.text, "# hi\nbody\n");

  // Owner-only preview is NOT confined to the root: an absolute path OUTSIDE it streams as-is (the
  // remote OS's read permission is the boundary, unlike browse/git which stay confined).
  const outside = await mkdtemp(join(tmpdir(), "qiyan-rout-"));
  await writeFile(join(outside, "notes.txt"), "outside\n");
  const out = await collect(await remoteReadStream(d, "testhost", root, join(outside, "notes.txt")));
  assert.equal(out.text, "outside\n");

  // INJECTION: a path full of shell metacharacters — INCLUDING a single quote, the char q() escapes as
  // '\'' — must be a literal filename (no command runs).
  const marker = join(root, "PWNED");
  const evil = await collect(await remoteReadStream(d, "testhost", root, "x'\"; touch " + marker + " ; echo `touch " + marker + "` $(touch " + marker + ") #"));
  assert.notEqual(evil.code, 0);                       // nonexistent literal file → error
  await assert.rejects(stat(marker));                  // nothing executed
});

test("remoteUploadFile writes a confined new file and never overwrites", async () => {
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-rupload-"));
  await mkdir(join(root, "sub"));
  assert.deepEqual(await remoteUploadFile(d, "testhost", root, "sub/new file.txt", Buffer.from("remote upload\n")), {
    ok: true, path: "sub/new file.txt",
  });
  assert.equal(await readFile(join(root, "sub/new file.txt"), "utf8"), "remote upload\n");
  assert.ok("error" in await remoteUploadFile(d, "testhost", root, "sub/new file.txt", Buffer.from("replace")));
  assert.equal((await readdir(join(root, "sub"))).some((name) => name.startsWith(".qiyan-upload-")), false);
  assert.ok("error" in await remoteUploadFile(d, "testhost", root, "../escape.txt", Buffer.from("escape")));
});

test("remoteCreateEntry creates confined empty files and directories without overwriting", async () => {
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-rcreate-"));
  await mkdir(join(root, "sub"));
  assert.deepEqual(await remoteCreateEntry(d, "testhost", root, "sub/new.txt", "file"), {
    ok: true, path: "sub/new.txt",
  });
  assert.equal(await readFile(join(root, "sub/new.txt"), "utf8"), "");
  assert.deepEqual(await remoteCreateEntry(d, "testhost", root, "sub/new-dir", "dir"), {
    ok: true, path: "sub/new-dir",
  });
  assert.equal((await stat(join(root, "sub/new-dir"))).isDirectory(), true);
  assert.ok("error" in await remoteCreateEntry(d, "testhost", root, "sub/new.txt", "file"));
  assert.ok("error" in await remoteCreateEntry(d, "testhost", root, "../escape", "dir"));
});

test("remoteRunCommand runs a bounded one-shot command in the remote project", async () => {
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-rexec-"));
  const ok = await remoteRunCommand(d, "testhost", root, "printf 'remote ok\\n'; pwd", {
    maxBytes: 4096, timeoutMs: 5_000,
  });
  assert.equal(ok.exitCode, 0);
  assert.match(ok.stdout, /remote ok/);
  assert.match(ok.stdout, new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  const nonzero = await remoteRunCommand(d, "testhost", root, "printf 'bad\\n' >&2; exit 7", {
    maxBytes: 4096, timeoutMs: 5_000,
  });
  assert.equal(nonzero.exitCode, 7);
  assert.match(nonzero.stderr, /bad/);
  const reservedLookingExit = await remoteRunCommand(d, "testhost", root, "exit 6", {
    maxBytes: 4096, timeoutMs: 5_000,
  });
  assert.equal(reservedLookingExit.exitCode, 6);
  assert.equal(reservedLookingExit.error, undefined);
  const sshReservedExit = await remoteRunCommand(d, "testhost", root, "exit 255", {
    maxBytes: 4096, timeoutMs: 5_000,
  });
  assert.equal(sshReservedExit.exitCode, 255);
  assert.equal(sshReservedExit.error, undefined);
  assert.equal((await remoteRunCommand(d, "testhost", root, "vim x", {
    maxBytes: 4096, timeoutMs: 5_000,
  })).error, "blocked");
  const noninteractive = await remoteRunCommand(
    d,
    "testhost",
    root,
    "printf '%s' \"$PAGER,$SYSTEMD_PAGER,$MANPAGER,$GIT_TERMINAL_PROMPT,$GCM_INTERACTIVE,$SSH_ASKPASS_REQUIRE\"",
    { maxBytes: 4096, timeoutMs: 5_000 },
  );
  assert.equal(noninteractive.stdout, "cat,cat,cat,0,Never,force");
  const timedOut = await remoteRunCommand(d, "testhost", root, "trap '' TERM; sleep 30 & pid=$!; awk '{print $1, $22}' /proc/$pid/stat; wait", {
    maxBytes: 4096, timeoutMs: 1_000,
  });
  assert.equal(timedOut.timedOut, true);
  const [timedOutPidRaw, timedOutStart] = timedOut.stdout.trim().split(/\s+/u);
  const timedOutPid = Number(timedOutPidRaw);
  assert.ok(Number.isSafeInteger(timedOutPid) && timedOutPid > 1);
  assert.ok(timedOutStart);
  await assertProcessStopped(timedOutPid, timedOutStart!);
  const truncated = await remoteRunCommand(d, "testhost", root, "yes abcdefgh | head -c 100000", {
    maxBytes: 1024, timeoutMs: 5_000,
  });
  assert.equal(truncated.truncated, true);
  assert.ok(Buffer.byteLength(truncated.stdout) <= 1024);
  const backgrounded = await remoteRunCommand(d, "testhost", root, "sleep 30 & pid=$!; awk '{print $1, $22}' /proc/$pid/stat", {
    maxBytes: 4096, timeoutMs: 5_000,
  });
  assert.equal(backgrounded.exitCode, 0);
  const [backgroundPidRaw, backgroundStart] = backgrounded.stdout.trim().split(/\s+/u);
  const backgroundPid = Number(backgroundPidRaw);
  assert.ok(Number.isSafeInteger(backgroundPid) && backgroundPid > 1);
  assert.ok(backgroundStart);
  await assertProcessStopped(backgroundPid, backgroundStart!);
});

test("remote git status/diff/stage lifecycle + diff escape refused", async () => {
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-rgit-"));
  await run("git", ["-C", root, "init", "-q", "-b", "main"]);
  await run("git", ["-C", root, "config", "user.email", "t@t"]);
  await run("git", ["-C", root, "config", "user.name", "t"]);
  await writeFile(join(root, "f.txt"), "hello\n");

  const st = await remoteGitStatus(d, "testhost", root, "");
  assert.ok(!("error" in st) && st.branch === "main" && st.untracked.includes("f.txt"));
  const diff = await remoteGitDiff(d, "testhost", root, "", "f.txt", false);
  assert.ok("diff" in diff && diff.diff.includes("hello"));
  assert.deepEqual(await remoteGitStage(d, "testhost", root, "", "f.txt"), { ok: true });
  const st2 = await remoteGitStatus(d, "testhost", root, "");
  assert.ok(!("error" in st2) && st2.staged.includes("f.txt"));
  assert.ok("error" in (await remoteGitDiff(d, "testhost", root, "", "/etc/hostname", false))); // --no-index leak refused
});

test("remoteDiscover finds subdir repos when the root isn't a repo", async () => {
  const d = await deps();
  const base = await mkdtemp(join(tmpdir(), "qiyan-rdisc-"));
  await mkdir(join(base, "a")); await run("git", ["-C", join(base, "a"), "init", "-q"]);
  await mkdir(join(base, "b")); await run("git", ["-C", join(base, "b"), "init", "-q"]);
  await mkdir(join(base, "plain"));
  const repos = await remoteDiscover(d, "testhost", base);
  assert.deepEqual([...repos].sort(), ["a", "b"]);
});

void chmod; // (kept for potential symlink-perm tests)

test("mobile remote previews preserve binary data and refuse non-project files", async (t) => {
  const { remotePreview } = await import("../../src/webui/web-remote.ts");
  const { symlink, rm, link } = await import("node:fs/promises");
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-preview-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = "spaces and 'quote.png";
  await writeFile(join(root, file), Buffer.from([0, 1, 200, 254, 255]));
  await symlink("..", join(root, "outside"));
  assert.deepEqual(await remotePreview(d, "preview-test", root, file, 4), Buffer.from([0, 1, 200, 254]));
  assert.equal(await remotePreview(d, "preview-test", root, "outside/other", 10), undefined);
  assert.equal(await remotePreview(d, "preview-test", root, ".", 10), undefined);
  await link(join(root, file), join(root, "alias.png"));
  assert.equal(await remotePreview(d, "preview-test", root, "alias.png", 10), undefined);
});

test("scoped streaming reads large SSH files from the checked descriptor", async (t) => {
  const { remotePreviewStream } = await import("../../src/webui/web-remote.ts");
  const { symlink, rm, link } = await import("node:fs/promises");
  const d = await deps();
  const root = await mkdtemp(join(tmpdir(), "qiyan-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = "spaces and 'quote.pdf";
  const size = 5 * 1024 * 1024;
  await writeFile(join(root, file), Buffer.alloc(size, 42));
  const open = (name: string) => remotePreviewStream(d, "stream-test", root, name, new AbortController().signal, size);
  const result = await open(file);
  assert.equal(result.size, size);
  let total = 0;
  for await (const chunk of result.chunks) {
    assert.ok(chunk.length < size);
    assert.ok(chunk.every((n: number) => n === 42));
    total += chunk.length;
  }
  assert.equal(total, size);
  result.close();
  const tooBig = await remotePreviewStream(d, "stream-test", root, file, new AbortController().signal, 1);
  assert.equal(tooBig.size, size);
  try {
    for await (const _ of tooBig.chunks) assert.fail("oversized file body crossed SSH");
  } finally {
    tooBig.close();
  }
  await symlink(file, join(root, "alias.pdf"));
  await assert.rejects(open("alias.pdf"));
  await link(join(root, file), join(root, "second.pdf"));
  await assert.rejects(open(file));
});

test("the final bytes of an SSH download wait for a successful exit and exact size", async () => {
  const { streamPreview } = await import("../../src/client-api/file-preview.ts");
  const d = await deps();
  const config = {
    files: {
      maxFileBytes: 100,
      fileTarget: () => ({ transport: "remote", host: "short-read", projectDir: "/work" }),
    },
    remote: () => d,
  } as unknown as import("../../src/webui/web-server.ts").WebServerOptions;
  for (const [count, status] of [[9, 0], [3, 1]]) {
    await writeFile(d.sshBinary, `#!/bin/bash
if [ "$1" = "-G" ]; then printf 'hostname localhost\\nuser u\\nport 22\\ncontrolmaster no\\n'; exit 0; fi
printf '${count}\\nabc'
exit ${status}
`);
    let delivered = 0;
    await assert.rejects(streamPreview(config, "test", "foo.pdf", {
      signal: new AbortController().signal,
      async write(_kind, _size, bytes) { delivered += bytes.length; },
    }, () => true));
    assert.ok(delivered < count!);
  }
});
