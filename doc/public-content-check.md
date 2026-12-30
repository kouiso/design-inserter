# 公開内容チェック

このリポは公開されている。issue・issue コメント・PR 本文・PR のレビューコメントとレビュー本文に、公開してはいけない内容が混ざっていないかを、作成時と編集時に検査する（#114 項目1）。

- 検査するだけ。本文の自動編集・削除はしない。
- 当たると検査が赤になり、目印つきのコメントを 1 つ作る。PR 本文は、赤・緑を出す実行とコメントを書く実行が別（下の「PR 本文の流れ」）。コメントに書くのは「規則名・行番号・件数」だけで、**当たった文字は書かない**（ログにも出さない）。
- 直して再検査で当たらなくなると、同じコメントが「OK」に更新される。
- コメントを書く前に、今の本文を API で読み直す（古い実行が後から動いて新しい結果を上書きしないため）。読み直せない時は、起動した時の本文で検査する。
- 使う認証は `GITHUB_TOKEN` だけ（外部サービス・新しい認証情報は不要）。コメントを書く実行は、スクリプトと規則ファイルに**常に既定の枝（main）の物**を使う（checkout の `ref` に `github.event.repository.default_branch` を明示）。PR の head・merge は取り出さない。PR 本文の赤・緑を出すジョブだけは、PR 側の版を読み取り専用・secret なしで動かす。

## 構成

| ファイル | 役割 |
|---|---|
| `.github/workflows/public-content-check.yml` | 起動条件。issues / issue_comment / pull_request / pull_request_review_comment / pull_request_review |
| `.github/workflows/pr-public-content-comment.yml` | PR 本文の検査の後を受けて（`workflow_run`）コメントを書く中継 |
| `.github/scripts/public-content-check.mjs` | 検査本体（依存なしの Node）。`scan(text, rules)` が純関数 |
| `.github/public-content-rules.json` | 形の決まった汎用規則（公開してよい物だけ） |
| `tests/public-content-check.test.mjs` | 単体テストと、ローカルの偽 GitHub API サーバーを使った実走テスト |

## PR 本文の流れ

2026-12-02 から、公開リポの `pull_request_target` は GitHub が既定で遮断する（[GitHub の告知](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/)）。設定を緩めて戻さず、起動を 2 つに分ける。

1. 判定: `public-content-check.yml` の `check-pr` ジョブ（`pull_request` の opened / edited / reopened / synchronize）。権限は `contents: read` だけ。トークンも secret も渡さず、`CHECK_ONLY=1` で API を呼ばず、イベントの JSON だけで赤・緑を出す。synchronize は、衝突中の PR では起動しないので、解消した push で検査するため。
2. コメント: `pr-public-content-comment.yml`（`workflow_run`、完了のたび。結果では絞らない）。GitHub が payload に入れる head のリポ id と枝名で PR を API から引き直し、**今の**タイトルと本文を検査してコメントを作る・更新する。PR 側の出力や artifact は使わない。対象は、開いている PR と、閉じた後に更新された PR（実行の作成の 5 分前以降）。

- 持ち主の追加規則（`PUBLIC_CONTENT_EXTRA_RULES`）は中継側にだけ渡す。**PR のチェック欄の赤は汎用規則だけ**で決まる。持ち主指定の語に当たったことは、中継側のコメントと、中継側の実行（Actions の一覧）の赤で分かる。
- 中継の終了コード: 0 = 当たりなし・対象なし、1 = 当たりあり、2 = 実行の失敗（コメントを書けなかった場合を含む）。複数の PR があれば一番大きい値。
- 「外の人に見せるもの」の区別は、API が返す PR の `author_association` で行う。無い・知らない値なら外の人として扱う。

限界:

- コメントは main に入ってから動く（`workflow_run` は既定の枝の定義だけが動く）。赤・緑は develop に入れば develop 向けの PR で動く。
- PR の作者は、PR の中で判定側の workflow・スクリプト・規則を書き換えて赤を外せる。うっかりを知らせる検査で、悪意を止める物ではない（コメント側は既定の枝の定義なので書き換えられないが、判定側の workflow の名前を変えたり消したりすると起動しなくなる）。
- 衝突中の PR では起動しない。
- 初めて貢献する人のフォークからの PR は、リポの設定により、持ち主が実行を承認するまで動かないことがある。

## 初期の汎用規則

- 秘密の値: AWS アクセスキー、GitHub トークン、Slack トークン、OpenAI / Anthropic 型の API キー、Stripe の本番キー（`sk_live_` / `rk_live_`）、`Bearer eyJ…`（JWT）、Google の `AIza…`、秘密鍵の見出し。
- 名前つきの値の代入。名前ごとに 4 つの規則に分け、厳しさを変えている。`=` `:` `=>` 全角コロンで値を入れている形（日本語の名前だけ `は` も）。
  - `secret-assignment`（引用符つき）: `password` / `passwd` / `pwd`（`=` だけ）/ `secret` / `api_key` / `AUTH_KEY` / `…_SALT` / `パスワード` / `暗証番号` などへ、引用符つきの値（8 文字以上。8〜15 文字は数字か記号を含むとき。数字だけの `"12345678"` も当たる）。`secret` / `api_key` / `AUTH_KEY` など（password 系を除く）は、引用符なしでも英字と数字を含む 20 文字以上で当たる。
  - `secret-assignment-bare`（引用符なしの password 系）: `password` / `passwd` / `pwd`（`=` だけ）/ `パスワード` / `暗証番号` へ、引用符なしの 8 文字以上（英字と、数字か記号を含む。ドット入りも可）。区切りは `:` `=` `＝` `=>`（日本語の名前は `は` も）。`|` は、**行頭が `|` の表の行の形**（`| password | 値 |`、名前は 5 列目までのどこでもよい）のときだけ区切りとして認める。`echo $X | sha256sum` のようなパイプには使わない。名前の後ろに付く語は、`policy` `length` `min` `max` `rule` `reset` `hash` `field` `label` `strength` `regex` `pattern` `hint` `type` `required` `history` `expire` `attempts` `count` などのとき当てない（`password_policy`、`password_hash` など。語は名前の直後か `_` `-` の後ろだけを見るので、`passwordForAdmin` の `min` には反応しない）。それ以外の付き方（`DB_PASSWORD_PRODUCTION`、`PASSWORD_PROD`、`password_confirm`、`password2`）は当てる。値が `~` で始まる物、`password` / `passwd` / `pass` だけの値、見本によく使われる弱い値 `password1` / `password12` / `password123` / `password1234`、`process.env.X` のような参照、アルゴリズム名（`PBKDF2-SHA256` など）、`sha256sum` / `md5sum` などのコマンド名、`min8+symbol` や `8+chars` のような方針の説明は当てない。`password2024` や `Pass1234` は当てる。
  - **型の注記の形だけの除外**: 型の注記とみなすのは、英語の `password:` / `password?:` の直後の値で、(a) 値の後ろが `;` `>` `[` のとき、または (b) 値が型らしい語尾（`Hash` `Digest` `Type` `String` `Str` `Array` `Buffer` `Bytes` `Field` `Input` `Value` と、その後ろの数字）で終わり、後ろが `,` `|` `)` か行末のとき。この形のときだけ、パスカルケースの名前（`Uint8Array`、`SecretStr`、`Sha256Digest`、`PasswordHash256`）を当てない。`=` `＝` `は` `|` と日本語の名前の形には効かせない（`DB_PASSWORD=Summer2024`、`パスワード: Tanaka1985` は当たる）。
  - **判断（英語の `password:` の行末など）**: 行末の `password: Summer2024` のような「単語＋数字」の値は、型らしい語尾（`Hash` など）を持たないので**当てる**（前回までは当てなかったが、本物を逃すので改めた）。代わりに、`;` `>` `[` の前は、型の注記が強く疑われるので、型らしい語尾が無くても当てない。`,` `|` `)` と行末は、本物の値と型名の両方がありうるので、型らしい語尾を要求する（`|` は表の区切りか型の合併か区別がつかないため。`password: Summer2024 |` は当たり、`password?: Sha256Digest | null;` は当たらない）。型名がこの語尾に当たらない場合（`password: Foo` など）は誤検知になりうる。
  - `secret-assignment-token`（`token` / `トークン`。誤検知が多い名前）: 引用符つき 16 文字以上、引用符なしは 32 文字以上。ドット区切りの名前や版（`color.primary.500`、`v1.2.0`）は当てない。**ドット区切りの除外は、この規則だけが持つ**（`password: "Summer.2024"` や `api_key: "abC123.dEf456.gHi789"` は当たる）。
  - `secret-assignment-define`（PHP の `define`）: 名前が `…PASSWORD` なら値は何でも 8 文字以上。WordPress の `AUTH_KEY` / `SECURE_AUTH_KEY` / `LOGGED_IN_KEY` / `NONCE_KEY` と各 `_SALT`、`…_SECRET_KEY` は、数字か記号を含む 8 文字以上。定数名は大文字小文字を区別し、それ以外の定数（`DI_CACHE_KEY`、`MONKEY`）には当てない。
  - どの規則も、`GITHUB_TOKEN` という語、`process.env.X`、`${{ secrets.X }}`、URL・パス、見本の値（`your-` で始まる、`xxxx` を含む、値の全体が `…_here`・`changeme`・`put your …`）には当たらない。
- 資格情報つきの DB 接続文字列（postgres / mysql / mongodb / redis）。
- 個人のメールアドレス（`users.noreply.github.com`・`noreply@`・example.com/.org/.net・example.jp・`git@`・画像などのファイル名・URL の資格情報（`://user:pass@host`）は除く。`?email=`・`#`・パスの後ろに付いたメールは当てる）。
- 全規則とも、行を NFKC にそろえた形、`%XX` を戻した形（全角の `＠`、`%40`、全角英字）、Markdown の `コード` と `**強調**` / `__強調__` を除いた形でも照合する（`` password: `Summer2024` `` のように書かれた資格情報も拾う）。行番号は元の行のまま、形違いで二重に数えない。名前の直後の注記（`パスワード（本番）: …`）も許す。

## 顧客名・禁止語・DB 名などを足す（持ち主向け）

顧客名・禁止語・DB の名前と ID・秘密の名前・弱点や攻め方の手順は、**このファイルに書かない**。公開リポに一覧を置いた時点で、その一覧が外に漏れるため。

代わりに、Actions の secret `PUBLIC_CONTENT_EXTRA_RULES` に、規則の配列を JSON で入れる。ワークフローが環境変数として検査スクリプトに渡し、未設定なら何も足さない。secret を作るかどうか・誰が管理するかは持ち主が決める（コードからは作らない）。

```json
[
  { "id": "customer-names", "label": "顧客名", "flags": "i", "words": ["顧客A", "顧客Aの略称"] },
  { "id": "customer-amount", "label": "顧客名と同じ行の金額", "sameLineAs": "customer-names",
    "patterns": ["[¥￥][ \\t]*[0-9][0-9,]*", "[0-9][0-9,.]*[ \\t]*(?:万|千|億)?円"] },
  { "id": "banned-words", "label": "禁止語", "flags": "i", "words": ["禁止語1"] },
  { "id": "attack-procedures", "label": "弱点や攻め方の手順", "flags": "i", "patterns": ["具体的な言い回し.*手順"] }
]
```

規則の書き方:

- `id` ・ `label`: 持ち主の目印。**コメントにもログにも出ない**（持ち主指定の規則は、まとめて総称「持ち主指定の語」と表示される）。それでも、ここに顧客名などの本物の語を書かない（設定の誤りのエラーには規則の id が出る）。
- `words`: そのまま探す語。大文字小文字は区別しない。全角・半角も区別しない。記号を含んでも正規表現として扱われない。
- `patterns`: 正規表現（JavaScript）。JSON なので `\` は `\\` と書く。1 行ずつ検査するので、複数行にまたがる式は使えない。**`flags` を書かなければ大文字小文字を区別する**。空文字に当たる式は読み込み時に拒否される。
- `flags`: 正規表現の旗（`i` = 大文字小文字を区別しない）。
- `exclude`: 当たった文字がこの正規表現にも当たったら、当たりから外す（見本の除外用）。
- `excludeBefore`: 当たった位置の直前 256 文字がこの正規表現に当たったら外す（文脈による除外）。
- `sameLineAs`: 別の規則の id。その規則が当たった行でだけ検査する。参照先の `words` / `patterns` が空なら、この規則は何もしない。上の例では、顧客名と同じ行に円・¥ の金額があるときだけ当たる。
- 既存の汎用規則と同じ `id` を書いたときに足せるのは、`exclude` / `excludeBefore` だけ（例: 個人メールの `exclude` に会社の代表アドレスを足す）。`words` / `patterns` などを書くと、規則の id だけを出して exit 2 で止まる（汎用規則の行番号は外の人にも見せるので、持ち主の語を混ぜると一覧を当てられるため）。語を足したいときは、新しい `id` の規則にする。
- `words` `patterns` `exclude` `excludeBefore` は文字列の配列でなければならない（違うと検査は exit 2 で止まる。ログには中身を出さず、規則の id だけを出す）。JSON が壊れている・正規表現が使えないときも同じ。
- 追加規則に使える項目は `id` `label` `flags` `words` `patterns` `exclude` `excludeBefore` `sameLineAs` だけ。これ以外の項目（綴りの間違いなど）があると、規則の id と項目名だけを出して exit 2 で止まる。新しい `id` の規則で `words` も `patterns` も空（または無い）のときも exit 2（何にも当たらない規則を、効いていると思い込まないため）。

### 外の人に見せるもの

- 投稿者（`author_association`）が `OWNER` `MEMBER` `COLLABORATOR` のときだけ、「持ち主指定の語」の行番号と件数を出す。
- それ以外の投稿者（外の人）には、行番号も件数も出さず、「該当あり」だけを出す（コメントにもログにも）。汎用規則の行番号と件数は、誰にでも出す。
- **それでも残る危険**: 外の人が、候補の語を 1 回の投稿に 1 つずつ入れて何度も投稿・編集すると、「該当あり」の有無から、secret の一覧に入っている語を 1 つずつ絞り込める。完全には防げない（語の数が多いほど、1 語ずつ当てるのに必要な投稿も増えるが、ゼロにはならない）。語を当てられること自体が困る一覧は、この仕組みに入れず、非公開の場所での確認にする。
- `exclude` / `excludeBefore` も同じ種類の危険を持つ。外の人が候補を投稿して「当たらなかった」ことから、除外の一覧に入っている語（たとえば許可した会社のドメイン）を絞り込める。除外に入れる語も、当てられて困らないものだけにする。

### 制約

- PR 本文の赤・緑（`check-pr`）は汎用規則だけで決まる（上の「PR 本文の流れ」）。
- フォークからの PR のレビューコメント・レビュー本文では、GitHub が読み取り専用のトークンにし、secret も渡さない。コメントは書けず（赤の結果だけが残る）、追加規則も効かず、汎用規則だけで検査する。
- `pull_request_review` と `pull_request_review_comment` は、**ワークフローの定義そのものが PR 側の版**で動く（GitHub の仕様）。checkout で既定の枝のスクリプトを使うので、PR の中のスクリプトは動かないが、PR がワークフローの定義を書き換えれば、その PR 上のレビューの検査は外せる。issue・issue コメントの検査と PR 本文へのコメントは、既定の枝の定義で動く。PR 本文の赤・緑は PR 側の版で動くので外せる。

## いつ効くか

- `issues` / `issue_comment` / `workflow_run`（PR 本文へのコメント）: **既定の枝（main）にある物だけ**が動く。develop にマージしただけでは動かず、develop から main へのリリース後に効き始める。
- `pull_request`（PR 本文の赤・緑）: develop に入ると、develop 向けの PR で動き始める。
- `pull_request_review` / `pull_request_review_comment`: 定義が PR 側の版になるので、develop に入ると、**develop 向けの PR で（main へのリリース前から）動き始める**。ただし実行するスクリプトは既定の枝（main）の物なので、main にスクリプトが入るまでは「既定の枝に無いので検査しません」と通知して成功で終わる（この 2 つのイベントだけ。ほかのイベントでスクリプトが無いのは異常なので `::error` を出して赤にする）。

## テストの流れ

- `pnpm test`（`script/test.mjs` の `testPublicContentCheck`）。`task ci:fast` と `node .github/ci/run.mjs js|local` の `js-test` 経由でも流れる。
- `.github/workflows/ci.yml` の `Public content check tests` ステップ（develop 向けの PR でも流れる）。
- 単独: `node --test tests/public-content-check.test.mjs`
- ワークフローの構文: `actionlint .github/workflows/public-content-check.yml .github/workflows/pr-public-content-comment.yml`
