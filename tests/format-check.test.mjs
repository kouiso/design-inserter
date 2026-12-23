import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  COMMENT_AUTHOR,
  MARKER,
  apiBase,
  buildComment,
  checkPr,
  hasContent,
  shouldSkip,
} from "../.github/scripts/format-check.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = join(root, ".github/scripts/format-check.mjs");

const GOOD_PR = `## 関連 Issue
- Refs #114

## 概要・背景・妥協点
書き方チェックを足す。

## やったこと
- スクリプトを足した。

## やっていないこと
- 公開内容チェック。
`;

// ---------- 純関数 ----------

// PR の 3 節。本文の読み方のテストは、後ろの節をそろえて「概要」「変更内容」の扱いを見る。
const REF = "## 関連Issue\nRefs #1";
const TAIL = `## 変更内容\nx\n${REF}`;
const GREEN = { ok: true, missing: [], empty: [], invalid: [] };
const ALL = ["概要", "変更内容", "関連Issue"];

test("PR: 見出しが足りないと missing に名前が定義の順で出る", () => {
  const r = checkPr("## 変更内容\nあり\n");
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["概要", "関連Issue"]);
  assert.deepEqual(r.empty, []);
});

test("PR: 空の本文・null は全部 missing", () => {
  for (const body of ["", null, undefined, "   \n\n"]) {
    assert.deepEqual(checkPr(body).missing, ALL);
  }
});

test("PR: 見出しは # 〜 #### を許し、頭が一致すれば足す語を許す", () => {
  const body = ["# 概要・目的\nあり", "### 変更内容（2 点）\nあり", "#### **関連Issue**\nRefs #1"].join("\n\n");
  assert.equal(checkPr(body).ok, true);
  assert.equal(checkPr("## 概要\nあり\n\n## 変更内容\nあり\n\n## 関連Issue など\nRefs #1").ok, true);
});

test("PR: 見出しの途中にだけ語がある・5 階層以上は見出しと見なさない", () => {
  const body = GOOD_PR.replace("## 概要", "## この概要").replace("## やったこと", "##### やったこと");
  assert.deepEqual(checkPr(body).missing, ["概要", "変更内容"]);
});

test("未記入扱い: 見出しだけ・「-」だけ・「- [ ]」だけ・コメントだけ・空白だけ", () => {
  for (const blank of ["", "-\n", "- [ ]\n- [ ] \n", "<!-- ここに書く\n複数行のコメント -->\n", "   \n\t\n"]) {
    const r = checkPr(`## 概要\n${blank}\n## 変更内容\n${blank}\n## 関連Issue\n${blank}`);
    assert.equal(r.ok, false, JSON.stringify(blank));
    assert.deepEqual(r.missing, [], JSON.stringify(blank));
    assert.deepEqual(r.empty, ALL, JSON.stringify(blank));
  }
});

test("未記入扱い: _No response_ と番号だけの箇条書き", () => {
  assert.equal(hasContent("_No response_"), false);
  assert.equal(hasContent("1."), false);
  assert.equal(hasContent("* [x]"), false);
  assert.equal(hasContent("- [ ] テストを書く"), true);
  assert.equal(hasContent("<!-- c -->\n本文"), true);
  assert.equal(hasContent("#114 を直す"), true);
});

test("見出しだけ → 文字を足すと直る（赤→緑）", () => {
  const bad = GOOD_PR.replace("- スクリプトを足した。", "-");
  assert.deepEqual(checkPr(bad).empty, ["変更内容"]);
  assert.equal(checkPr(GOOD_PR).ok, true);
});

test("コードブロック内の # は見出しにしない", () => {
  const r = checkPr("## 概要\n```\n## 変更内容\n```\n");
  assert.ok(r.missing.includes("変更内容"));
});

test("深い見出しの下の文は親の節の中身になる / 見出しだけの子は中身にならない", () => {
  const withChild = GOOD_PR.replace("- スクリプトを足した。", "#### 手順\n- スクリプトを足した。");
  assert.equal(checkPr(withChild).ok, true);
  const onlyChild = GOOD_PR.replace("- スクリプトを足した。", "#### 手順\n");
  assert.deepEqual(checkPr(onlyChild).empty, ["変更内容"]);
});

test("PR: 概要・変更内容・関連Issue がそろえば OK（スクショ・その他は任意）", () => {
  assert.equal(checkPr(GOOD_PR).ok, true);
  const classic = "## 概要\nあり\n\n## 変更内容\n- あり\n\n## 関連Issue\nCloses #12\n";
  assert.equal(checkPr(classic).ok, true);
});

test("PR: 「概要・背景・妥協点」は概要、「やったこと」は変更内容として数える", () => {
  const body = "## 概要・背景・妥協点\nあり\n## やったこと\nあり\n## 関連 Issue\nRefs #1";
  assert.deepEqual(checkPr(body), { ok: true, missing: [], empty: [], invalid: [] });
});

test("PR: 見出しが足りない・空のとき missing / empty", () => {
  const r = checkPr("## 概要\n\n## 関連Issue\n- Refs #1\n");
  assert.deepEqual(r.missing, ["変更内容"]);
  assert.deepEqual(r.empty, ["概要"]);
  assert.equal(r.ok, false);
});

test("PR: 関連Issue 節に Closes / Refs と番号が要る（大文字小文字は問わない）", () => {
  const withRef = (ref) => `## 概要\nあり\n## 変更内容\nあり\n## 関連Issue\n${ref}\n`;
  for (const ok of ["Closes #1", "closes #1", "REFS #22", "refs #3", "- Refs #114（項目2）", "Closes: #5", "Refs kouiso/design-inserter#114"]) {
    assert.equal(checkPr(withRef(ok)).ok, true, ok);
  }
  // Fixes / Resolves も GitHub が閉じる語なので許す
  for (const ok of ["Fixes #1", "fixes #1", "Resolves #2", "resolved #3", "Closed #4"]) {
    assert.equal(checkPr(withRef(ok)).ok, true, ok);
  }
  for (const bad of ["#114", "なし", "Closes", "Refs #abc", "see #114", "Closes#1"]) {
    const r = checkPr(withRef(bad));
    assert.equal(r.ok, false, bad);
    assert.deepEqual(r.invalid.map((i) => i.name), ["関連Issue"], bad);
  }
});

test("PR: Closes は関連Issue 節の外にあっても数えない", () => {
  const body = "## 概要\nCloses #1\n## 変更内容\nあり\n## 関連Issue\n- なし\n";
  assert.equal(checkPr(body).ok, false);
});

test("対象外: bot（type も login の [bot] も）", () => {
  assert.ok(shouldSkip({ user: { login: "renovate[bot]", type: "User" } }));
  assert.ok(shouldSkip({ user: { login: "someapp", type: "Bot" } }));
  assert.equal(shouldSkip({ user: { login: "someone", type: "User" } }), null);
});

test("対象外: 下書きの PR だけ（ラベルや本文では除外しない）", () => {
  const user = { login: "someone", type: "User" };
  assert.ok(shouldSkip({ user, draft: true }));
  assert.equal(shouldSkip({ user, draft: false }), null);
  assert.equal(shouldSkip({ user, labels: [{ name: "alert" }] }), null);
  assert.equal(shouldSkip({ user, body: "### メモ（任意）\n" }), null);
});

test("コメントは見出し名だけで、本文の文字を引用しない", () => {
  const secret = "SECRET-VALUE-SHOULD-NOT-ECHO";
  const comment = buildComment(checkPr(`## 概要\n${secret}\n`));
  assert.ok(comment.startsWith(MARKER));
  assert.ok(!comment.includes(secret));
  assert.match(comment, /変更内容（「やったこと」でも可）/);
  assert.match(buildComment(checkPr(GOOD_PR)), /OK/);
});

test("API の基点は GITHUB_API_URL から読む（既定は api.github.com）", () => {
  assert.equal(apiBase({}), "https://api.github.com");
  assert.equal(apiBase({ GITHUB_API_URL: "http://127.0.0.1:1234/" }), "http://127.0.0.1:1234");
});

// ---------- workflow の形（base のスクリプトだけを使うこと） ----------

test("workflow: 権限は最小、PR の head を取り出さない、actions は SHA 固定", () => {
  const yml = readFileSync(join(root, ".github/workflows/issue-pr-format-check.yml"), "utf8");
  assert.match(yml, /^name: PR Format Check$/m);
  assert.match(
    yml,
    /^on:\n {2}pull_request_target:\n {4}types: \[opened, edited, reopened, ready_for_review, converted_to_draft\]\n\n/m,
  );
  // 全体は contents: read だけ。書き込み権限はジョブに要る分だけ。
  assert.match(yml, /^permissions:\n {2}contents: read\n\n/m);
  const jobs = yml.split(/^jobs:\n/m)[1];
  assert.deepEqual([...jobs.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]), ["pr-check"]);
  assert.match(jobs, /if: github\.event_name == 'pull_request_target'/);
  assert.match(jobs, /permissions:\n {6}contents: read\n {6}pull-requests: write\n/);
  assert.doesNotMatch(yml, /issues:/);
  // checkout は資格情報を残さず、スクリプトのディレクトリだけ取る
  assert.equal([...yml.matchAll(/persist-credentials: false/g)].length, 1);
  assert.equal([...yml.matchAll(/sparse-checkout: \.github\/scripts\n/g)].length, 1);
  // 同じ PR の実行は新しい方だけ残す
  assert.doesNotMatch(yml, /^concurrency:/m);
  assert.match(
    jobs,
    /concurrency:\n {6}group: format-check-pr-\$\{\{ github\.event\.pull_request\.number \}\}\n {6}cancel-in-progress: true\n/,
  );
  assert.doesNotMatch(yml, /\bpull_request:\s*$/m);
  assert.doesNotMatch(yml, /pull_request\.head|head_ref|head\.sha|head\.ref/);
  assert.doesNotMatch(yml, /^\s+ref:/m);
  assert.doesNotMatch(yml, /secrets\.(?!GITHUB_TOKEN)/);
  assert.doesNotMatch(yml, /\$\{\{\s*github\.event\.(issue|pull_request)\.(body|title)/);
  for (const m of yml.matchAll(/uses:\s*(\S+)/g)) {
    assert.match(m[1], /@[0-9a-f]{40}$/, `SHA 固定でない: ${m[1]}`);
  }
});

// ---------- 偽の GitHub API を立てて、スクリプトを実際に走らせる ----------

function startFakeApi(initialComments = []) {
  const state = {
    comments: initialComments.map((c, i) => ({ id: 100 + i, ...c })),
    requests: [],
    nextId: 1000,
    failWith: null,
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const body = raw ? JSON.parse(raw) : undefined;
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, body, auth: req.headers.authorization });
      const send = (status, json) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (state.failWith) return send(state.failWith, { message: "boom" });
      const list = url.pathname.match(/^\/repos\/o\/r\/issues\/(\d+)\/comments$/);
      const one = url.pathname.match(/^\/repos\/o\/r\/issues\/comments\/(\d+)$/);
      if (req.method === "GET" && list) {
        const perPage = Number(url.searchParams.get("per_page"));
        const page = Number(url.searchParams.get("page"));
        return send(200, state.comments.slice((page - 1) * perPage, page * perPage));
      }
      if (req.method === "POST" && list) {
        const created = { id: state.nextId++, user: { login: COMMENT_AUTHOR }, body: body.body };
        state.comments.push(created);
        return send(201, created);
      }
      if (req.method === "PATCH" && one) {
        const target = state.comments.find((c) => c.id === Number(one[1]));
        if (!target) return send(404, { message: "no" });
        target.body = body.body;
        return send(200, target);
      }
      return send(404, { message: "unexpected" });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      state.url = `http://127.0.0.1:${server.address().port}`;
      state.close = () => new Promise((r) => server.close(r));
      state.writes = () => state.requests.filter((r) => r.method !== "GET");
      resolve(state);
    });
  });
}

function runScript(api, event, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "format-check-"));
  const eventPath = join(dir, "event.json");
  writeFileSync(eventPath, JSON.stringify(event));
  const env = {
    PATH: process.env.PATH,
    GITHUB_API_URL: api.url,
    GITHUB_TOKEN: "test-token-not-real",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_EVENT_PATH: eventPath,
    ...extraEnv,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      resolve({ code, stdout, stderr });
    });
  });
}

const human = { login: "someone", type: "User" };
// issue のイベント（検査しない側の確認にだけ使う）。
const issueEvent = (body) => ({ action: "opened", issue: { number: 7, body, user: human, labels: [] } });
const prEvent = (body, extra = {}) => ({
  action: "opened",
  pull_request: { number: 8, body, user: human, draft: false, ...extra },
});

test("実行: 足りない PR → コメントを 1 つ作って exit 1、直すと同じコメントが OK に更新されて exit 0", async () => {
  const api = await startFakeApi();
  try {
    const bad = await runScript(api, prEvent("## 概要\nあり\n"));
    assert.equal(bad.code, 1, bad.stderr);
    assert.equal(api.writes().length, 1);
    assert.equal(api.writes()[0].method, "POST");
    assert.equal(api.writes()[0].path, "/repos/o/r/issues/8/comments");
    assert.equal(api.writes()[0].auth, "Bearer test-token-not-real");
    assert.ok(api.writes()[0].body.body.startsWith(MARKER));
    assert.equal(api.comments.length, 1);

    // まだ足りないまま編集 → 新規投稿しない（内容が同じなら何も書かない）
    const again = await runScript(api, { ...prEvent("## 概要\nあり\n"), action: "edited" });
    assert.equal(again.code, 1);
    assert.equal(api.writes().length, 1);

    // 少しだけ直した（足りない項目が変わる）→ 同じコメントを PATCH
    const partial = await runScript(api, prEvent("## 概要\nあり\n## 変更内容\nあり\n"));
    assert.equal(partial.code, 1);
    assert.equal(api.writes().length, 2);
    assert.equal(api.writes()[1].method, "PATCH");
    assert.equal(api.writes()[1].path, "/repos/o/r/issues/comments/1000");
    assert.equal(api.comments.length, 1);
    assert.ok(!api.comments[0].body.includes("変更内容"));

    // 全部そろった → 同じコメントを OK に更新、exit 0
    const good = await runScript(api, prEvent(GOOD_PR));
    assert.equal(good.code, 0, good.stderr);
    assert.equal(api.writes().length, 3);
    assert.equal(api.writes()[2].method, "PATCH");
    assert.match(api.comments[0].body, /書き方チェック: OK/);
    assert.equal(api.comments.length, 1);

    // OK のまま再実行 → 何も書かない
    const goodAgain = await runScript(api, { ...prEvent(GOOD_PR), action: "edited" });
    assert.equal(goodAgain.code, 0);
    assert.equal(api.writes().length, 3);
  } finally {
    await api.close();
  }
});

test("実行: 最初からそろっている PR は何も書かず exit 0", async () => {
  const api = await startFakeApi();
  try {
    assert.equal((await runScript(api, prEvent(GOOD_PR))).code, 0);
    assert.equal(api.writes().length, 0);
  } finally {
    await api.close();
  }
});

test("実行: PR の関連Issue に番号が無い → 赤、Refs を足すと緑", async () => {
  const api = await startFakeApi();
  try {
    const bad = await runScript(api, prEvent(GOOD_PR.replace("Refs #114", "なし")));
    assert.equal(bad.code, 1, bad.stderr);
    assert.equal(api.writes()[0].path, "/repos/o/r/issues/8/comments");
    assert.match(api.comments[0].body, /Closes #番号/);
    const fixed = await runScript(api, prEvent(GOOD_PR, { action: "edited" }));
    assert.equal(fixed.code, 0);
    assert.match(api.comments[0].body, /OK/);
    assert.equal(api.comments.length, 1);
  } finally {
    await api.close();
  }
});

test("実行: 下書き PR は何も書かず exit 0（目印コメントを探すだけ）", async () => {
  const api = await startFakeApi();
  try {
    const r = await runScript(api, prEvent("何も書いていない", { draft: true }));
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /skip/);
    assert.equal(api.writes().length, 0);
    assert.ok(api.requests.every((q) => q.method === "GET"));
  } finally {
    await api.close();
  }
});

test("実行: bot が作った PR は API を 1 回も呼ばず exit 0（API が 500 を返す状態でも）", async () => {
  const api = await startFakeApi();
  try {
    api.failWith = 500;
    const cases = [
      prEvent("何も無い", { user: { login: "dependabot[bot]", type: "Bot" } }),
      prEvent("何も無い", { user: { login: "someapp", type: "Bot" } }),
      prEvent("何も無い", { user: { login: "x[bot]", type: "User" } }),
    ];
    for (const event of cases) {
      const r = await runScript(api, event);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /skip: bot/);
    }
    assert.equal(api.requests.length, 0);
    // bot ではない物は、同じ状態だと API 失敗で exit 2
    assert.equal((await runScript(api, prEvent("何も無い"))).code, 2);
    // 下書きなど bot 以外の対象外は、目印コメントを探すので API を呼ぶ
    assert.equal((await runScript(api, prEvent("何も無い", { draft: true }))).code, 2);
  } finally {
    await api.close();
  }
});

test("実行: 後から対象外になった（下書きに戻した）PR の赤いコメントは「対象外」に更新される", async () => {
  const api = await startFakeApi();
  try {
    assert.equal((await runScript(api, prEvent("書いていない"))).code, 1);
    assert.match(api.comments[0].body, /足りない項目があります/);
    // 下書きに戻した
    const draft = await runScript(api, { ...prEvent("書いていない", { draft: true }), action: "converted_to_draft" });
    assert.equal(draft.code, 0, draft.stderr);
    assert.equal(api.writes().length, 2);
    assert.equal(api.writes()[1].method, "PATCH");
    assert.match(api.comments[0].body, /対象外になったので検査しません/);
    assert.ok(api.comments[0].body.startsWith(MARKER));
    // 同じ対象外をもう一度 → 書かない
    await runScript(api, { ...prEvent("書いていない", { draft: true }), action: "edited" });
    assert.equal(api.writes().length, 2);
    // 下書きを外すと、同じコメントがまた検査結果に戻る
    assert.equal((await runScript(api, { ...prEvent("書いていない"), action: "ready_for_review" })).code, 1);
    assert.equal(api.comments.length, 1);
    assert.match(api.comments[0].body, /足りない項目があります/);
  } finally {
    await api.close();
  }
});

test("実行: ready_for_review で下書きでなくなった PR は検査する", async () => {
  const api = await startFakeApi();
  try {
    const r = await runScript(api, { ...prEvent("書いていない", { draft: false }), action: "ready_for_review" });
    assert.equal(r.code, 1);
    assert.equal(api.writes().length, 1);
  } finally {
    await api.close();
  }
});

test("実行: 目印だけ真似た他人のコメントは更新せず、2 ページ目にある自分のコメントは見つける", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ user: human, body: `c${i}` }));
  const api = await startFakeApi([
    { user: human, body: `${MARKER}\n偽物` },
    ...filler.slice(1),
    { user: { login: COMMENT_AUTHOR }, body: `${MARKER}\n古い内容` },
  ]);
  try {
    const r = await runScript(api, prEvent("## 概要\nあり\n"));
    assert.equal(r.code, 1, r.stderr);
    assert.equal(api.writes().length, 1);
    assert.equal(api.writes()[0].method, "PATCH");
    assert.equal(api.writes()[0].path, "/repos/o/r/issues/comments/200");
    assert.ok(api.requests.some((q) => q.method === "GET" && q.query.includes("page=2")));
    assert.equal(api.comments[0].body, `${MARKER}\n偽物`);
  } finally {
    await api.close();
  }
});

test("実行: API 失敗・トークン無し・イベント無しは exit 2（書き方の不備の exit 1 と区別する）", async () => {
  const api = await startFakeApi();
  try {
    api.failWith = 500;
    const failed = await runScript(api, prEvent("## 概要\nあり\n"));
    assert.equal(failed.code, 2);
    assert.match(failed.stderr, /HTTP 500/);
    api.failWith = null;
    assert.equal((await runScript(api, prEvent(GOOD_PR), { GITHUB_TOKEN: undefined })).code, 2);
    assert.equal((await runScript(api, { action: "opened" })).code, 2);
  } finally {
    await api.close();
  }
});

// ---------- アカウント既定の様式（kouiso/.github）との整合 ----------

// 既定の pull_request_template.md の、このチェックが見る部分（コメントと初期値は原文のまま）。
const DEFAULT_PR_TEMPLATE_UNFILLED = `## 関連 Issue

<!-- 最後の PR だけ SBI を Closes。途中の PR と PBI は Refs。別リポジトリの場合: Closes オーナー名/リポジトリ名#番号 -->

- Closes #
- Refs:

## 概要・背景・妥協点

<!--
何を・なぜ を1〜2行で。結論から。
- Issue の記述と違う進め方をした箇所と、その理由
-->

## やったこと

<!-- 1行に1つ。変更が3つ以上なら「対象 / 変更 / 理由」の表にする。 -->

-

## やっていないこと

- なし

## Before / After

> [!TIP]
> 画面まわりならスクリーンショット・動画を前後で並べる。

| Before | After |
| --- | --- |
| | |
`;

test("既定の PR テンプレートは、書く前は赤・書くと緑", () => {
  const r = checkPr(DEFAULT_PR_TEMPLATE_UNFILLED);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(r.empty, ["概要", "変更内容"]);
  assert.deepEqual(r.invalid.map((i) => i.name), ["関連Issue"]);

  const filled = DEFAULT_PR_TEMPLATE_UNFILLED.replace("- Closes #\n- Refs:", "- Closes #12\n- Refs: #3")
    .replace("-->\n\n## やったこと", "-->\nチェックを足す。\n\n## やったこと")
    .replace("-->\n\n-\n", "-->\n\n- スクリプトを足した\n");
  assert.deepEqual(checkPr(filled), { ok: true, missing: [], empty: [], invalid: [] });
  // 「Closes #」「Refs:」だけ残して番号を書かないと赤のまま
  assert.equal(checkPr(filled.replace("- Closes #12\n- Refs: #3", "- Closes #\n- Refs:")).ok, false);
});

test("テンプレートを書き換えずに出した欄（案内の囲み・- [ ] だけ・ラベルだけ）は未記入", () => {
  const guide = "> [!TIP]\n> ここは案内文です。\n\n- [ ]";
  const labels = "- 本当はこうなってほしい：\n- 実際はこうなった：\n- どうしたら同じことが起きるか：";
  assert.deepEqual(checkPr(`## 概要\n${labels}\n## 変更内容\n${guide}\n${REF}`).empty, ["概要", "変更内容"]);
  assert.equal(hasContent("> [!TIP]\n> 案内\n\n- [ ] 書いた"), true);
  assert.equal(hasContent("> 引用だけ"), true);
});

// ---------- 別エージェントのレビュー指摘（1〜10）に対応するテスト ----------

test("レビュー1: フェンスの外の HTML コメントの中の見出しは見出しにしない（未記入が緑にならない）", () => {
  const r = checkPr(`## 概要\n<!--\n## 変更内容 の例\n- x\n-->\n${REF}`);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["変更内容"]);
  // 本文ぜんぶがコメント
  const all = checkPr(`<!--\n${GOOD_PR}\n-->`);
  assert.equal(all.ok, false);
  assert.deepEqual(all.missing, ALL);
  // 閉じていないコメントは本文の終わりまで
  const open = checkPr(`## 概要\nあり\n<!--\n${TAIL}`);
  assert.equal(open.ok, false);
  assert.deepEqual(open.missing, ["変更内容", "関連Issue"]);
  // 1 行のコメント、行の途中から始まるコメント、同じ行で閉じて続く見出し
  assert.deepEqual(checkPr(`<!-- ## 概要 -->\n${REF}`).missing, ["概要", "変更内容"]);
  assert.ok(checkPr(`## 概要\nあり <!--\n## 変更内容\n-->\n${TAIL}`).ok);
  // フェンス（コードブロック）の中の <!-- はコメントを始めない
  const fenced = checkPr(`## 概要\n\`\`\`\n<!--\n\`\`\`\nあり\n${TAIL}`);
  assert.equal(fenced.ok, true);
  // コメントの中の番号は関連Issue に数えない
  const pr = checkPr("## 関連 Issue\n<!--\n## 概要 の例\nRefs #1\n-->\n## やったこと\n-");
  assert.deepEqual(pr.missing, ["概要"]);
  assert.deepEqual(pr.empty, ["変更内容", "関連Issue"]);
  assert.equal(pr.ok, false);
});

test("レビュー2: 節は別の必須見出し（別名を含む）で切れる", () => {
  assert.deepEqual(checkPr(`# 概要\n## 変更内容\nx\n${REF}`).empty, ["概要"]);
  const alias = checkPr(`## 概要\n### やったこと\nx\n${REF}`);
  assert.deepEqual(alias.empty, ["概要"]);
  assert.equal(alias.missing.length, 0);
  // 必須でない深い見出しは、これまでどおり親の節の中身になる
  assert.equal(checkPr("# 概要\n## 補足\nx\n# 変更内容\nx\n# 関連Issue\nRefs #1").ok, true);
  assert.equal(checkPr("## 概要\n### 補足\nx\n## 変更内容\nx\n## 関連Issue\nRefs #1").ok, true);
});

test("レビュー3: フェンスは開いた長さを覚え、閉じは同じ文字・同じ長さ以上・情報文字列なし・字下げ3以下", () => {
  const tail = TAIL;
  const missingNow = (body) => checkPr(body).missing.includes("変更内容");
  // 4 本で開けたら 3 本では閉じない
  assert.ok(missingNow(`## 概要\n\`\`\`\`\n\`\`\`\n${tail}\n\`\`\`\`\n`));
  // 情報文字列つきでは閉じない
  assert.ok(missingNow(`## 概要\n\`\`\`\n\`\`\`js\n${tail}\n\`\`\`\n`));
  // 別の文字では閉じない
  assert.ok(missingNow(`## 概要\n~~~\n\`\`\`\n${tail}\n~~~\n`));
  assert.ok(missingNow(`## 概要\n\`\`\`\n~~~\n${tail}\n\`\`\`\n`));
  // 字下げ 4 以上では閉じない・開かない
  assert.ok(missingNow(`## 概要\n\`\`\`\n    \`\`\`\n${tail}\n\`\`\`\n`));
  assert.equal(missingNow(`## 概要\n    \`\`\`\n${tail}\n`), false);
  // 正しく閉じれば、その後ろの見出しは本物（長い閉じ・字下げ 3 までは閉じる）
  assert.equal(missingNow(`## 概要\n\`\`\`\n\`\`\`\`\n${tail}`), false);
  assert.equal(missingNow(`## 概要\n\`\`\`\n   \`\`\`  \n${tail}`), false);
  assert.equal(missingNow(`## 概要\n~~~~\ncode\n~~~~~\n${tail}`), false);
  // 閉じないフェンスは本文の終わりまで
  assert.ok(missingNow(`## 概要\n\`\`\`\n${tail}`));
  // 空のコードブロックだけの節は未記入
  assert.deepEqual(checkPr(`## 概要\n\`\`\`\n\`\`\`\n${tail}`).empty, ["概要"]);
  assert.equal(checkPr(`## 概要\n\`\`\`\nコード\n\`\`\`\n${tail}`).ok, true);
});

test("レビュー4: 区切り線・引用記号だけ・ゼロ幅文字・&nbsp;・<br>・「・」だけ・空の表は未記入", () => {
  for (const blank of [
    "---",
    "***",
    "___",
    "- - -",
    ">",
    "> ",
    "> >",
    "​",
    "​‌‍⁠﻿",
    "​- ​",
    "&nbsp;",
    "&#160;",
    "&NBSP;",
    " ",
    "<br>",
    "<br/>",
    "<BR />",
    "&nbsp;<br>&nbsp;",
    "・",
    "• ",
    "| |",
    "|  |  |\n| --- | --- |\n|   |   |",
    "| :--- | ---: |",
  ]) {
    assert.equal(hasContent(blank), false, JSON.stringify(blank));
    assert.deepEqual(checkPr(`## 概要\n${blank}\n${TAIL}`).empty, ["概要"], JSON.stringify(blank));
  }
  for (const filled of ["| 項目 | 内容 |", "・書いた", "<br>x", "&nbsp;x", "> 引用した", "--- 注意", "-x"]) {
    assert.equal(hasContent(filled), true, filled);
  }
});

test("レビュー5: 見出しの頭の番号・記号・【】・絵文字は落として一致を見る", () => {
  const decorate = (a, b, c) => `${a}\nx\n${b}\nx\n${c}\nRefs #1`;
  for (const headings of [
    ["## 1. 概要", "## ② やったこと", "## 【関連 Issue】"],
    ["## ① 概要", "## 【変更内容】", "## 🎯 関連Issue"],
    ["## ❗️ 概要", "## 2) 変更内容", "## ・関連Issue"],
    ["## (3) 概要", "## ２．変更内容", "## 関連Issue"],
  ]) {
    assert.deepEqual(checkPr(decorate(...headings)), GREEN, headings.join(" "));
  }
  // 頭ではなく途中にだけ語がある物は、これまでどおり一致しない
  assert.deepEqual(checkPr("## 2026年の概要\nx").missing.includes("概要"), true);
});

test("レビュー6: Refs:#3（コロンの後に空白なし）も通る。キーワードと # の間が空なら通らない", () => {
  const pr = (ref) => `## 概要\nx\n## 変更内容\nx\n## 関連Issue\n${ref}\n`;
  for (const ok of ["Refs:#3", "Refs : #3", "closes:#9", "- Fixes:kouiso/design-inserter#1", "Refs:  #3"]) {
    assert.equal(checkPr(pr(ok)).ok, true, ok);
  }
  for (const bad of ["Closes#1", "Refs:", "Refs: abc", "Refs #"]) {
    assert.equal(checkPr(pr(bad)).ok, false, bad);
  }
});

test("レビュー10: CRLF 本文・全角英字の見出し", () => {
  const crlf = (s) => s.replace(/\n/g, "\r\n");
  assert.deepEqual(checkPr(crlf(GOOD_PR)), GREEN);
  // CRLF のコメント・フェンス・未記入
  const bad = crlf(`## 概要\n<!--\n## 変更内容\n-->\n\`\`\`\n## 関連Issue\n\`\`\`\n`);
  assert.deepEqual(checkPr(bad).missing, ["変更内容", "関連Issue"]);
  assert.deepEqual(checkPr(crlf("## 概要\n-\n")).empty, ["概要"]);
  // 全角英字・全角空白・全角ハイフン
  assert.equal(checkPr("## 概要\nx\n## 変更内容\nx\n## 関連　Ｉｓｓｕｅ\nRefs #1").ok, true);
  assert.equal(checkPr("## 概要\nx\n## 変更内容\nx\n## ＩＳＳＵＥ 関連\nRefs #1").missing[0], "関連Issue");
  assert.equal(checkPr("## 概要\nx\n## 変更内容\nx\n## 関連ＩＳＳＵＥ\nＲｅｆｓ #1").ok, false);
});

test("実行: CRLF の本文でもコメントに本文の見出し行を写さない", async () => {
  const api = await startFakeApi();
  try {
    const body = "## 概要\r\n<!--\r\n## 変更内容\r\n-->\r\n";
    const r = await runScript(api, prEvent(body));
    assert.equal(r.code, 1, r.stderr);
    assert.match(api.comments[0].body, /変更内容/);
    assert.ok(!api.comments[0].body.includes("## 変更内容\r"));
  } finally {
    await api.close();
  }
});

// ---------- 再レビュー（b33e083）の指摘 2 に対応するテスト ----------

test("再レビュー2: 閉じない <!-- は行頭の時だけ本文の終わりまで。行の途中・バッククォートの中は別", () => {
  const tail = TAIL;
  // バッククォートで書いた <!-- は文字。見出しを失わない
  const inline = checkPr(`## 概要\nHTML コメント（\`<!--\`）だけの欄は未記入\n${tail}`);
  assert.deepEqual(inline, GREEN);
  assert.equal(checkPr(`## 概要\n\`\`<!--\`\` と書く\n${tail}`).ok, true);
  // 後ろに普通のコメント（--> がある）があっても、バッククォートの中の <!-- はそれと組にならない
  const withLaterComment = `## 概要\nHTML コメント（\`<!--\`）の話\n${tail}\n<!-- 末尾の普通のコメント -->`;
  assert.deepEqual(checkPr(withLaterComment), GREEN);
  assert.equal(checkPr(`## 概要\n\`<!--\` と \`-->\` の話\n${tail}`).ok, true);
  // 行の途中で始まり、本文のどこにも閉じが無い → ただの文字
  assert.equal(checkPr(`## 概要\n文の途中に <!-- がある\n${tail}`).ok, true);
  // 字下げ 4 以上の行頭も、閉じが無ければただの文字
  assert.equal(checkPr(`## 概要\n    <!--\n${tail}`).ok, true);
  // 行の途中で始まり、同じ段落の後ろに --> がある → コメント（間の文は中身にしない）
  assert.deepEqual(checkPr(`## 概要\n- <!--\nx\n-->\n${tail}`).empty, ["概要"]);
  assert.equal(checkPr(`## 概要\nあり <!-- 注釈\n続き -->\n${tail}`).ok, true);
  // 見出しの行をまたぐ <!-- は、行の途中で始まる限りコメントにしない（見出しを守る）
  assert.equal(checkPr(`## 概要\nあり <!--\n${tail}\n-->`).ok, true);
  // 行頭（字下げ 3 まで）で始まり閉じが無い → 本文の終わりまでコメント
  for (const lead of ["<!--", "   <!--", "<!-- 始まり"]) {
    const open = checkPr(`## 概要\nあり\n${lead}\n${tail}`);
    assert.equal(open.ok, false, lead);
    assert.ok(open.missing.includes("変更内容"), lead);
  }
  // 同じ行で閉じるコメントは、前後の文字を残して取り除く
  assert.deepEqual(checkPr(`## 概要\n<!-- a --> x <!-- b -->\n${tail}`).empty, []);
  assert.deepEqual(checkPr(`## 概要\n<!-- a --> <!-- b -->\n${tail}`).empty, ["概要"]);
});

// ---------- 再々レビュー（64d4178）の指摘 1 に対応するテスト ----------

test("再々レビュー1: 文の途中の閉じない <!-- は、同じ段落に --> がある時だけコメント。フェンスの中の --> は数えない", () => {
  const base = `## 概要\n記号 <!-- と\n${TAIL}`;
  assert.deepEqual(checkPr(base), GREEN);
  // (a) 後ろの別の行に完結したコメント、(b) 後ろの文に --> 、(c) フェンスの中の -->
  assert.deepEqual(checkPr(`${base}\n<!-- メモ -->`), GREEN);
  assert.deepEqual(checkPr(`${base}\n赤 --> 緑`), GREEN);
  assert.deepEqual(checkPr(`${base}\n\`\`\`\na --> b\n\`\`\``), GREEN);
  // 空行で段落が切れたあとの --> も数えない
  assert.deepEqual(checkPr(`## 概要\n記号 <!-- と\n\n赤 --> 緑\n${TAIL}`), GREEN);
  // 空行の後ろの --> と組にすると「本文」が消えて概要が未記入になる。空行で切ることを縛る
  assert.deepEqual(checkPr(`## 概要\n- <!-- a\n\n本文\n-->\n${TAIL}`), GREEN);
  // 同じ段落の中のフェンスの手前までしか見ない
  assert.deepEqual(checkPr(`## 概要\n記号 <!-- と\n\`\`\`\na --> b\n\`\`\`\n${TAIL}`), GREEN);
  // 同じ段落に --> があれば、コメントとして中身から除く
  assert.deepEqual(checkPr(`## 概要\n- <!--\nx\n赤\n-->\n${TAIL}`).empty, ["概要"]);
  // 行頭で始まる閉じないコメントは、これまでどおり本文の終わりまで
  assert.equal(checkPr(`## 概要\nあり\n<!-- 始まり\n${TAIL}`).ok, false);
});

// ---------- issue は検査しない（アカウント既定の issue フォームで作る決まりのため） ----------

// アカウント既定の ISSUE_TEMPLATE/{bug,feature,todo,sbi}.yml の textarea / dropdown / input の label。
const DEFAULT_ISSUE_FORMS = {
  bug: [
    "なぜ直したいか（必須）",
    "再現手順（必須）",
    "現状（実際の動作）（必須）",
    "期待動作（必須）",
    "発生頻度（必須）",
    "端末 / OS / ブラウザ / 影響範囲（必須）",
    "スクリーンショット / GIF / 動画 / Figma（必須）",
    "やり方の指定（任意・技術向け）",
    "完成の定義（必須）",
    "その他",
  ],
  feature: [
    "なぜやるのか（必須）",
    "スクリーンショット / GIF / 動画 / Figma",
    "やり方の指定（任意・技術向け）",
    "完成の定義（必須）",
    "その他",
  ],
  todo: ["依頼内容（必須）", "背景（任意）", "完了の定義（必須）", "期限（任意）"],
  sbi: ["メモ（任意）"],
};

test("実行: 既定の 4 フォームで作った issue は赤にならない（exit 0・API への要求 0 件）", async () => {
  const api = await startFakeApi();
  try {
    for (const [name, labels] of Object.entries(DEFAULT_ISSUE_FORMS)) {
      for (const value of ["書いた", "_No response_"]) {
        const body = labels.map((label) => `### ${label}\n\n${value}\n\n`).join("");
        for (const action of ["opened", "edited", "labeled", "unlabeled", "reopened"]) {
          const r = await runScript(api, { ...issueEvent(body), action });
          assert.equal(r.code, 0, `${name} ${action}: ${r.stdout}${r.stderr}`);
          assert.equal(r.stdout.trim().split("\n").length, 1, `${name} ${action}`);
        }
      }
    }
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

test("workflow: issues では起動せず、issues: write を持たない", () => {
  const yml = readFileSync(join(root, ".github/workflows/issue-pr-format-check.yml"), "utf8");
  assert.doesNotMatch(yml, /^\s+issues:/m);
  assert.doesNotMatch(yml, /issue-check|github\.event\.issue/);
});
