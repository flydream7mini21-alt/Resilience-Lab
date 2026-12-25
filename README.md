# Resilience Lab — Traffic & Failure Playground

予約処理の高トラフィック耐性を体験するポートフォリオです。画面は **React + TypeScript + Vite + React Router**、実験APIは既存の **FastAPI**、実験履歴は **SQLite WAL** で構成しています。ダッシュボード、負荷実験、実行履歴、設計ガイドをURL付きの画面に分け、機能を追加しやすくしました。

| 項目 | 採用技術 |
| --- | --- |
| アプリ名 | Resilience Lab |
| バックエンド | Python / FastAPI（既存実装を維持） |
| フロントエンド | React / TypeScript / Vite / React Router（既存実装を維持） |
| DB・周辺技術 | SQLite WAL、実験単位のインメモリToken Bucket |

## 画面

- **ダッシュボード** — 実験への導線、直近の結果、進め方を表示
- **負荷実験** — 10〜100並列、予約枠、遅延・429、レート制限、冪等キー、楽観ロック、フェイルセーフを設定
- **復旧・再試行** — スパイク／瞬断プリセット、自動バックオフ、再試行ログ、JSON結果出力
- **実行履歴** — SQLite WALのセッション別履歴から条件と指標を再表示
- **設計ガイド** — しくみ、観察点、トレードオフ、実装境界を説明

画面URLは `/`、`/experiment`、`/recovery`、`/history`、`/design` です。

## 開発環境

Python 3.10以上とNode.js 20.19以上が必要です。

ターミナル1でFastAPIを起動します。

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python -m uvicorn main:app --reload
```

ターミナル2でReact画面を起動します。

```powershell
cd frontend
npm.cmd install
npm.cmd run dev
```

`http://localhost:5173` を開きます。Viteが `/api` をFastAPIの `http://127.0.0.1:8000` へ転送します。

## 本番ビルドとDocker

```powershell
cd frontend
npm.cmd ci
npm.cmd run build
cd ..
uvicorn main:app
```

本番ビルド後はFastAPIが `frontend/dist/resilience-lab.html` を配信します。編集するHTMLは `frontend/index.html` です。ビルド出力名を変えて、編集元と生成物を見分けやすくしています。DockerではReactをビルドしてからFastAPIコンテナへ成果物をコピーします。

```powershell
docker build -t resilience-lab .
docker run --rm -p 8000:8000 resilience-lab
```

`render.yaml` はRender Blueprint用です。GitHubへpushしたあと、RenderでBlueprintとして接続して公開できます。

## 実験モデル

- async taskで仮想クライアントを並行実行
- in-memory Token Bucketで初期バースト容量と毎秒の補充量を分けて制限
- 実験結果と条件をSQLite WALへ保存し、ブラウザーごとのランダムなセッションIDで履歴を分離
- 楽観ロックはversionの読み取りとcompare-and-swap更新の間で競合を発生させ、再試行を計測
- 冪等性キーの重複リプレイには同じ結果を返す
- レート制限超過とChaos注入をHTTP 429として集計
- 429と遅延タイムアウト504を指数バックオフ + jitterで再試行。Retry-After相当の待ち時間をログ化
- スパイク／瞬断プリセットで条件をワンクリック再現
- 重い処理の同時実行枠が埋まると、フェイルセーフは受付状態を返して処理を切り離す
- p95レイテンシとエラー率を100ms区間で表示

予約状態・Token Bucket・並行カウンタはFastAPIプロセス内のインメモリシミュレーションです。予約用の実データベースや外部サービスには接続しません。実験履歴だけをSQLite WALに記録します。ブラウザーごとのランダムセッションIDは履歴表示を分けるためのもので、認証情報ではありません。個人情報や秘密情報は保存しません。SQLiteファイルは `RESILIENCE_DB_PATH` で変更できます。受付と重い処理の分離は画面で理解するためのモデルで、永続キューは含みません。本番化する場合は共有ストレージ、永続キュー、分散レート制限、認証、監視を追加してください。

SQLiteはローカルでは `data/resilience_lab.sqlite3` に作られます。Renderなどのコンテナ環境では通常ファイルが再デプロイで消えるため、永続ディスクをマウントして `RESILIENCE_DB_PATH` をその配下へ設定してください。

## ローカル / CI の実HTTP負荷

公開画面は軽量な仮想クライアントの再現です。100並列の実HTTP接続はk6スクリプトをローカルまたはCIで実行し、実行結果をJSONで保存します。k6のインストール後、FastAPIを起動して実行してください。

```powershell
New-Item -ItemType Directory -Force reports
k6 run --summary-export=reports/k6-summary.json scripts/k6-resilience.js
```

スクリプトは100 VUsでAPIへ実際に接続します。各HTTPリクエストの中では10クライアントの軽量シナリオを実行するため、HTTP並列数とシミュレーション内並列数を分けて確認できます。画面の「結果JSONを保存」からはシミュレーション結果と再試行ログも保存できます。

## 技術選定メモ

今回Goへ置き換えずFastAPIを維持したのは、すでに負荷シナリオと画面APIが動いており、言語変更より実験機能と利用画面を優先したためです。10〜100並列の仮想クライアントならasyncioで比較シナリオを作りやすく、FastAPIはPydanticの入力検証とOpenAPI生成でパラメータを短いサイクルで追加できます。フロントはReact Routerで画面URLを分け、TypeScriptでパラメータとAPI結果の形を共有します。SQLite WALは履歴の読み書きを軽く保ち、Token Bucketはバースト容量と定常レートの違いを実験で見せます。実トラフィックを大量に処理する本番サービスへ進む段階ではGoを選ぶ余地があります。

Tailwind/shadcnへの置換は既存デザインを作り直すため、今回の変更範囲には含めていません。画面を追加する際は既存の共通スタイルとReactコンポーネントを利用できます。

## API

- `POST /api/experiments/run` — 負荷実験 (`X-Lab-Session` ヘッダー必須)
- `GET /api/experiments/history` — セッション別履歴
- `DELETE /api/experiments/history` — セッション別履歴削除
- `GET /api/health` — ヘルスチェック
- `/docs` — OpenAPI / Swagger UI

## 構成

```text
main.py                    FastAPIと並行実験API
frontend/src/App.tsx       React画面と画面遷移
frontend/src/app.css       画面固有スタイル
frontend/src/base.css      共通デザインシステム
frontend/vite.config.ts    開発時のAPIプロキシ
data/resilience_lab.sqlite3 SQLite WAL履歴DB（起動時に作成）
scripts/k6-resilience.js   100 VUのローカル / CI向けHTTP負荷
Dockerfile                 フロントビルド + API配信
render.yaml                Render Blueprint
```
