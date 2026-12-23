// コードの秘密検査（.github/workflows/trufflehog.yml）の契約と実走 (#114 項目4)。
// 偽の鍵は実行時に乱数から組み立てる。文字のまま書くと、この検査が自分の PR を赤にする。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomInt } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
// コメントの中の語で契約が通ったり落ちたりしないように、行コメントは落とす。
const yml = readFileSync(join(root, ".github/workflows/trufflehog.yml"), "utf8")
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

const inputValue = (name) =>
  yml.match(new RegExp(`^ +${name}: *(.*?)(?: +#.*)?$`, "m"))?.[1].replace(/^(["'])(.*)\1$/, "$2");

// ---------- workflow の形 ----------

test("workflow: action は SHA 固定、検査本体の image はタグ + digest 固定", () => {
  assert.match(yml, /uses: trufflesecurity\/trufflehog@[0-9a-f]{40}(\s|$)/);
  for (const m of yml.matchAll(/uses:\s*(\S+)/g)) {
    assert.match(m[1], /@[0-9a-f]{40}$/, `SHA 固定でない: ${m[1]}`);
  }
  assert.match(inputValue("version") ?? "", /^\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  // なぜ: 更新の PR が action の SHA だけを上げると、検査本体が古い版のまま残るため。
  const actionTag = yml.match(/trufflesecurity\/trufflehog@[0-9a-f]{40} # v(\S+)/)?.[1];
  assert.equal(inputValue("version")?.split("@")[0], actionTag, "action と検査本体の版が違う");
});

test("workflow: 確認できない鍵も赤にし、鍵の候補を外へ送らない", () => {
  const args = (inputValue("extra_args") ?? "").split(/\s+/);
  assert.ok(args.includes("--no-verification"), "--no-verification が無い");
  assert.ok(args.includes("--fail-on-scan-errors"), "--fail-on-scan-errors が無い");
  assert.doesNotMatch(yml, /--only-verified|--results|--exclude/);
  // 検査を黙って飛ばす書き方
  assert.doesNotMatch(yml, /^\s*(?:- )?(?:if|paths|paths-ignore):/m);
  assert.doesNotMatch(yml, /continue-on-error/);
});

test("workflow: PR と main への push で差分を見る。権限は読み取りだけ", () => {
  assert.match(yml, /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]\n/m);
  assert.match(yml, /fetch-depth: 0$/m);
  assert.match(yml, /persist-credentials: false$/m);
  assert.match(yml, /^permissions:\n {2}contents: read\n\n/m);
  assert.equal([...yml.matchAll(/permissions:/g)].length, 1);
  assert.doesNotMatch(yml, /: write\b/);
  assert.match(yml, /timeout-minutes: 10$/m);
});

test("workflow: 検査の後に、同じ image で実走テストを流す", () => {
  const [, afterScan = ""] = yml.split("uses: trufflesecurity/trufflehog@");
  assert.match(afterScan, /SECRET_SCAN_E2E: docker$/m);
  assert.match(afterScan, /run: node --test tests\/secret-scan\.test\.mjs$/m);
});

// ---------- 実走 ----------

const binary = process.env.TRUFFLEHOG_BIN;
const useDocker = process.env.SECRET_SCAN_E2E === "docker";

const pick = (chars) => chars[randomInt(chars.length)];
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";

// TruffleHog は英単語などを含む候補を「見本」として黙って捨てる。数字と英字を交互にすると
// 単語も同じ字の連続もできないので、乱数でも必ず当たる。
const alternating = (length, digits, letters) =>
  Array.from({ length }, (_, i) => pick(i % 2 === 0 ? digits : letters)).join("");

// AWS の secret は文字の散らばり（エントロピー）が低いと捨てられるので、同じ字を使わない。
function distinct(length, chars) {
  const pool = [...chars];
  return Array.from({ length }, () => pool.splice(randomInt(pool.length), 1)[0]).join("");
}

const fakes = {
  "AWS のキー対": () => {
    const id = `AKIA${alternating(16, "234567", UPPER)}`;
    const secret = distinct(40, UPPER + LOWER + DIGITS);
    return { text: `aws_access_key_id = ${id}\naws_secret_access_key = ${secret}\n`, values: [id, secret] };
  },
  "GitHub トークン": () => {
    const token = `ghp_${alternating(36, DIGITS, UPPER + LOWER)}`;
    return { text: `GITHUB_TOKEN=${token}\n`, values: [token] };
  },
  秘密鍵: () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    return { text: privateKey, values: privateKey.split("\n").filter((l) => l && !l.startsWith("-----")) };
  },
};

function run(command, args, cwd) {
  const r = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 180_000 });
  assert.ifError(r.error);
  return r;
}

function withRepo(body) {
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-"));
  const git = (...args) => {
    const r = run("git", args, dir);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (file, text) => {
    if (text === null) git("rm", "-q", file);
    else {
      writeFileSync(join(dir, file), text);
      git("add", file);
    }
    git("commit", "-q", "-m", file);
    return git("rev-parse", "HEAD");
  };
  try {
    chmodSync(dir, 0o755);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "secret scan test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false");
    const first = commit("README.md", "# sample\n");
    body({ dir, commit, first });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// action.yml の docker run と同じ形で起動する。
function scan(dir, base, head) {
  const extra = (inputValue("extra_args") ?? "").split(/\s+/).filter(Boolean);
  const args = (uri) => [
    "git", uri, "--since-commit", base, "--branch", head,
    "--fail", "--no-update", "--github-actions", ...extra,
  ];
  if (binary) return run(binary, args(`file://${dir}`), dir);
  const image = `ghcr.io/trufflesecurity/trufflehog:${inputValue("version") ?? "latest"}`;
  return run("docker", ["run", "--rm", "-v", ".:/tmp", "-w", "/tmp", image, ...args("file:///tmp/")], dir);
}

// 失敗の説明にも鍵の値を載せない（公開リポのログに残る）。
function assertExit(result, expected, values = []) {
  let output = `${result.stdout}${result.stderr}`;
  const leaked = values.some((v) => output.includes(v));
  for (const v of values) output = output.replaceAll(v, "[伏せた値]");
  assert.equal(result.status, expected, output);
  assert.equal(leaked, false, "出力に鍵の値がそのまま出た");
}

if (!binary && !useDocker) {
  console.log("# 秘密検査の実走はしていない（SECRET_SCAN_E2E=docker か TRUFFLEHOG_BIN=<絶対パス> で流す）");
} else {
  test("実走: 普通の文章とコードの差分は緑", () => {
    withRepo(({ dir, commit, first }) => {
      commit("notes.md", "API の token は環境変数から読む。password は書かない。\n");
      const head = commit("app.js", "const token = process.env.GITHUB_TOKEN;\nconsole.log(Boolean(token));\n");
      assertExit(scan(dir, first, head), 0);
    });
  });

  test("実走: 起点の commit が無くて検査できない時は緑にしない", () => {
    withRepo(({ dir, commit }) => {
      const { text, values } = fakes["秘密鍵"]();
      const head = commit("key.pem", text);
      const result = scan(dir, "1".repeat(40), head);
      assert.notEqual(result.status, 0, "検査できていないのに成功で終わった");
      assert.equal(values.some((v) => `${result.stdout}${result.stderr}`.includes(v)), false);
    });
  });

  for (const [name, make] of Object.entries(fakes)) {
    test(`実走: ${name}は赤で、値は出力に出ない`, () => {
      withRepo(({ dir, commit, first }) => {
        const { text, values } = make();
        const head = commit("config.txt", text);
        assertExit(scan(dir, first, head), 183, values);
      });
    });
  }

  test("実走: 足した鍵を次の commit で消しても赤", () => {
    withRepo(({ dir, commit, first }) => {
      const { text, values } = fakes["秘密鍵"]();
      commit("key.pem", text);
      const head = commit("key.pem", null);
      assertExit(scan(dir, first, head), 183, values);
    });
  });

  test("実走: BASE より前の commit にだけある鍵は緑（差分だけ見る）", () => {
    withRepo(({ dir, commit, first }) => {
      const { text, values } = fakes["秘密鍵"]();
      commit("key.pem", text);
      const base = commit("a.md", "a\n");
      const head = commit("b.md", "b\n");
      assertExit(scan(dir, base, head), 0, values);
      // 対照: 同じリポでも鍵の commit を含めて見れば赤（緑が検査の空振りでない）。
      assertExit(scan(dir, first, head), 183, values);
    });
  });
}
