// Slack へ通知する workflow (#114)。YAML に書いた script / run の中身を抜き出して、偽の GitHub と偽の curl で実走する。
// Slack へは何も送らない。develop 向け PR の job は依存を入れないので、YAML の parser は使わず字下げで切り出す。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const BOT = "github-actions[bot]";

/** 指定した step の `script: |` か `run: |` の中身を返す。 */
function block(file, stepName, key) {
  const lines = readFileSync(join(root, ".github/workflows", file), "utf8").split("\n");
  const step = lines.findIndex((l) => l.trim() === `- name: ${stepName}`);
  assert.notEqual(step, -1, `step が無い: ${stepName}`);
  const start = lines.findIndex((l, i) => i > step && l.trim() === `${key}: |`);
  assert.notEqual(start, -1, `${key} が無い: ${stepName}`);
  const indent = lines[start].indexOf(key);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= indent) break;
    body.push(line.slice(indent + 2));
  }
  return body.join("\n");
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

/** github-script の中身を、ページ分けする偽の GitHub API で動かす。 */
async function runScript(source, { comments = [], payload, env = {}, fetchImpl, createFails = false }) {
  const calls = { created: [], deleted: [] };
  const outputs = {};
  const failed = [];
  const listComments = async ({ page = 1, per_page: perPage = 30 }) => ({
    data: comments.slice((page - 1) * perPage, page * perPage),
  });
  const github = {
    rest: {
      issues: {
        listComments,
        createComment: async ({ body }) => {
          if (createFails) throw new Error("createComment failed");
          calls.created.push(body);
          return { data: { id: 900 + calls.created.length } };
        },
        deleteComment: async ({ comment_id: id }) => calls.deleted.push(id),
      },
    },
    paginate: async (method, params) => {
      const all = [];
      for (let page = 1; ; page += 1) {
        const { data } = await method({ ...params, page, per_page: 100 });
        all.push(...data);
        if (data.length < 100) return all;
      }
    },
  };
  const core = {
    setOutput: (k, v) => (outputs[k] = v),
    setFailed: (m) => failed.push(m),
    info: () => {},
    notice: () => {},
  };
  const context = { repo: { owner: "o", repo: "r" }, payload };
  const fn = new AsyncFunction("github", "context", "core", "process", "fetch", source);
  let error = null;
  try {
    await fn(github, context, core, { env }, fetchImpl);
  } catch (e) {
    error = e;
  }
  return { outputs, failed, calls, error };
}

/** run の中身を、送る内容を書き出すだけの偽の curl で動かす。 */
function runShell(source, env) {
  // jq が無いと bash の 127 だけが出て分かりにくいので、先に理由を言う。
  assert.equal(spawnSync("jq", ["--version"]).status, 0, "jq が無い。この試験は workflow の jq を実際に動かすので、jq を入れてから流す（doc/test-spec.md の「テスト環境」）");
  const dir = mkdtempSync(join(tmpdir(), "slack-workflow-"));
  try {
    const out = join(dir, "payload.json");
    const curl = join(dir, "curl");
    writeFileSync(curl, '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = "-d" ] && printf %s "$2" > "$PAYLOAD_OUT"; shift; done\necho \'{"ok":true}\'\n');
    chmodSync(curl, 0o755);
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", source], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, PAYLOAD_OUT: out, SLACK_BOT_TOKEN: "dummy", SLACK_CHANNEL_ID: "C0", ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- merge-quality-gate ----------

const gate = () => block("merge-quality-gate.yml", "Check for unresolved quality issues", "script");
const gatePayload = { pull_request: { number: 1 } };
const comment = (login, body) => ({ user: { login }, body });
const PROTECT = "<!-- protect-main-bot -->";
const LIGHTHOUSE = "<!-- lighthouse-ci -->\n| Performance | 🔴 12 |";

test("merge-quality-gate: 人が書いた目印コメントは数えない", async () => {
  const comments = [comment("someone", PROTECT), comment("someone", LIGHTHOUSE)];
  const result = await runScript(gate(), { comments, payload: gatePayload });
  assert.equal(result.error, null);
  assert.equal(result.outputs.has_issues, "false");
});

test("merge-quality-gate: github-actions[bot] の目印は 31 件目でも 101 件目でも拾う", async () => {
  for (const before of [30, 100]) {
    const filler = Array.from({ length: before }, () => comment("someone", "雑談"));
    const comments = [...filler, comment(BOT, PROTECT), comment(BOT, LIGHTHOUSE)];
    const result = await runScript(gate(), { comments, payload: gatePayload });
    assert.equal(result.outputs.has_issues, "true", `${before} 件の後ろ`);
    assert.deepEqual(JSON.parse(result.outputs.issues).map((i) => i.type), ["lighthouse", "protect-main"]);
  }
});

test("merge-quality-gate: PR の題の & < > は Slack の記法にしない", () => {
  const payload = runShell(block("merge-quality-gate.yml", "Notify Slack if unresolved issues", "run"), {
    ISSUES_JSON: JSON.stringify([{ message: "x" }]),
    PR_NUMBER: "7",
    PR_TITLE: "<!channel> & <@U1> a>b",
    PR_URL: "https://example.test/pull/7",
    ACTOR: "someone",
  });
  const field = payload.blocks[1].fields[0].text;
  assert.equal(field, "*PR:*\n<https://example.test/pull/7|#7 &lt;!channel&gt; &amp; &lt;@U1&gt; a&gt;b>");
});

// ---------- devin-slack-trigger ----------

const devin = (name) => block("devin-slack-trigger.yml", name, "script");
const MARKER = "<!-- devin-slack-triggered -->";
const issuePayload = (title) => ({ issue: { number: 5, title, html_url: "https://example.test/issues/5" } });
const devinEnv = { DEVIN_USER_ID: "UDEVIN", SLACK_BOT_TOKEN: "dummy", SLACK_CHANNEL_ID: "C0" };

test("devin-slack-trigger: 人が書いた送信済みの目印では止まらず、bot の目印でだけ止まる", async () => {
  const run = (comments) => runScript(devin("Check for duplicate trigger"), { comments, payload: issuePayload("t") });
  assert.equal((await run([comment("someone", MARKER)])).outputs.skip, "false");
  const filler = Array.from({ length: 100 }, () => comment("someone", "雑談"));
  assert.equal((await run([...filler, comment(BOT, MARKER)])).outputs.skip, "true");
});

/** 目印 → Slack の順の step を、偽の Slack で 1 回動かす。 */
async function post(title, { reply = { ok: true }, createFails = false, throws = false } = {}) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    if (throws) throw new Error("socket hang up");
    return { json: async () => reply };
  };
  const result = await runScript(devin("Post message to Slack"), {
    payload: issuePayload(title),
    env: devinEnv,
    fetchImpl,
    createFails,
  });
  return { sent, ...result };
}

test("devin-slack-trigger: 課題の題だけ置き換え、Devin への mention はそのまま", async () => {
  const { sent } = await post("<!here> & <@U1>");
  const lines = sent[0].text.split("\n");
  assert.equal(lines[0], "<@UDEVIN>");
  assert.equal(lines[2], "&lt;!here&gt; &amp; &lt;@U1&gt;");
});

test("devin-slack-trigger: 目印が書けなければ送らない（rerun で二重に送らない）", async () => {
  const { sent, error } = await post("t", { createFails: true });
  assert.equal(sent.length, 0);
  assert.ok(error);
});

test("devin-slack-trigger: 成功は目印を残し、Slack が断ったら目印を消してやり直せる", async () => {
  const ok = await post("t");
  assert.equal(ok.calls.created.length, 1);
  assert.ok(ok.calls.created[0].includes(MARKER));
  assert.deepEqual(ok.calls.deleted, []);
  const refused = await post("t", { reply: { ok: false, error: "channel_not_found" } });
  assert.deepEqual(refused.calls.deleted, [901]);
  assert.equal(refused.failed.length, 1);
});

test("devin-slack-trigger: 届いたか分からない失敗は目印を残し、やり直し方を出す", async () => {
  const result = await post("t", { throws: true });
  assert.deepEqual(result.calls.deleted, []);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0], /目印コメント/);
});
