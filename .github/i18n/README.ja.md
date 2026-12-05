<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/hero-en-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="../assets/hero-en.svg" />
  <img alt="dsh-autocompact" src="../assets/hero-en.svg" width="100%" />
</picture>
<p>
  <a href="../../LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="../../package.json"><img alt="Node >=24" src="https://img.shields.io/badge/node-%E2%89%A524-3A7BE0?style=flat-square&labelColor=24292F&logo=node.js&logoColor=white" /></a>
  <a href="../../package.json"><img alt="DSH 0.2.x" src="https://img.shields.io/badge/dsh-0.2.x-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="../../package.json"><img alt="TypeScript 5.9" src="https://img.shields.io/badge/typescript-5.9-3A7BE0?style=flat-square&labelColor=24292F&logo=typescript&logoColor=white" /></a>
  <a href="https://github.com/DDNdles/dont-compact-bench"><img alt="Benchmarks" src="https://img.shields.io/badge/benchmarks-dont--compact--bench-3A7BE0?style=flat-square&labelColor=24292F" /></a>
</p>
<p>
  <img alt="DeepSeek Harness" src="../assets/logo-dsh.png" width="22" height="22" align="absmiddle" />
  &nbsp;<strong>DeepSeek Harness</strong>
</p>
<p>
  <a href="../../README.md">简体中文</a> ·
  <a href="README.en.md">English</a> ·
  <strong>日本語</strong> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.pt.md">Português</a> ·
  <a href="README.ru.md">Русский</a>
</p>
<p>
  <a href="#ベンチマーク結果何もしないのが最善">01 ベンチマーク</a> &nbsp;&nbsp;
  <a href="#主な機能">02 主な機能</a> &nbsp;&nbsp;
  <a href="#仕組み">03 仕組み</a> &nbsp;&nbsp;
  <a href="#インストールと使い方">04 インストール</a> &nbsp;&nbsp;
  <a href="#リポジトリ構成">05 構成</a>
</p>
</div>

**DeepSeek Harness (DSH)** 向けの**ヘッドレス・タスク切替圧縮プラグイン**（`v0.5.0`）です。

Docker + Terminal-Bench 4.1 での実測検証の結果、結論は明確でした。**1M コンテキストウィンドウ＋高割引プレフィックスキャッシュの時代では、圧縮はシンプルなほど良く、ほとんどの単一タスクでは「何もしない」ことが最善です。**

そのため `v0.5.0` では独自の RTK 剪定・独自要約・フロントエンド UI・節約トークン表示をすべて削除し、**独自アルゴリズムを持たず DSH ネイティブ機能にも干渉しない**設計に整理しました。**1 つの会話内で明確に別タスクへ切り替える場面**にだけ効く 2 つの機能だけを残し、圧縮処理自体はすべて **DSH ネイティブ圧縮エンジン** へ直接委譲します。

1. **モデル呼び出し用 `compact_context` ツール**（DSH ネイティブ圧縮を実行）
2. **新規ユーザーメッセージ時のタスク切替判定**（主モデルが別タスクと判定したら DSH ネイティブ圧縮で過去履歴を畳む）

<p align="center">
  <img alt="Auto Compact ワークフロー概要" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## ベンチマーク結果：何もしないのが最善

評価ハーネス全体・全アルゴリズム実装・再現スクリプト・生ログは **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)** で公開しており、要約は [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md) にも収録しています。

### 1. 5 課題・単一セッション連続テスト（`subq/subq-savant-1.4` Max / 1M / サブエージェント無効）

Terminal-Bench 4.1 の公式 5 課題を**同一セッション内**で連続実行し、独立 Docker Verifier で採点した結果です。

| 方式 | 合格 | テスト通過 | ステップ数 | 総 Prompt | キャッシュ率 | ピーク | 50:1 費用 | 1合格コスト | 所要時間 | 圧縮挙動 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`**（標準 DSH） | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | 1〜4問目はほぼ動かず5問目で圧縮 |
| **`baseline_v1`**（`billion-context+rtk`） | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`**（可逆ページング） | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`**（＋新タスク分離） | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. 最難関単一課題 `risk-scorer-replay` の 4 段階並列比較（`subq/subq-savant-1.4` Max / 1M）

| 設定 (`in:cr:out`) | スコア | テスト | ステップ | 総 Prompt | キャッシュ率 | ピーク | 出力 Tok | 50:1 費用 | 時間 | 実行操作 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`**（最高閾値・未発火） | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0`（何もしない）** |
| **`50:1:200`**（480K ガードのみ） | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40`（経済ページング） | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4`（非キャッシュ強圧縮） | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### 結論
- **単一タスク・ホットキャッシュ・上限余裕ありでは何もしないのが最強**（`0/0/0` でキャッシュ率 99.5%、最速・最安・推論中断なし）。
- **凝った剪定や自律圧縮ほど逆効果になりやすい**：`billion-context + rtk` は `1/5`（455 ステップ）、強圧縮 `1:1:4` は 60 回の微細ページングを起こして `2/5`（433 ステップ・出力倍増）に悪化。
- **圧縮が本当に効く場面**：**同一会話内で別タスクへ切り替える際の旧履歴クリア**（5-in-1 でコストとピークをほぼ半減）と、ウィンドウ上限接近時の DSH 標準オーバーフロー圧縮だけです。**本プラグインはタスク切替のみに専念します。**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## 主な機能

| 機能 | モジュール | 説明 |
| --- | --- | --- |
| **1. モデル向け `compact_context` ツール** | `src/host/index.ts` + `compact.ts` | 最小限の `compact_context({ reason? })` ツールを登録し、無関係なタスク終了や話題転換時に DSH 標準の `ctx.compaction.compactRegion` を直接呼び出します |
| **2. 新規メッセージ時の新タスク判定** | `src/host/compact.ts` | ユーザーの新規送信ごとに現在の主モデルへ新タスクか判定（厳格 JSON `{"newTask": true\|false}`）させ、`true` なら回答前に DSH 標準の `ctx.compaction.compactRegion` で過去履歴を圧縮します |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## 仕組み

- **100% DSH ネイティブ圧縮**：独自要約プロンプト・独自イベント生成・ツール剪定の差し替えを行いません。`cordis.patch.yml` は標準モジュールを一切無効化せず、`tool-result-pruner`・`compaction-basic`・`/compact` をそのまま保持します。
- **UI ゼロ・設定画面ゼロ・節約統計ゼロ**：純粋な Node.js ヘッドレスバックエンド構成で、クライアントコードやシステムプロンプト注入は一切ありません。
- **安全なツールペア境界**：`toolPairingBalancedBefore` / `toolPairingBalancedAfter` を厳密に検証し、システムメッセージと現在のユーザー発話を保護します。

<img alt="04" src="../assets/route-04.svg" width="100%" />

## インストールと使い方

### 動作要件

| 依存関係 | 要件 | 備考 |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | CLI / Web / Desktop 対応 |
| Node.js | `>= 24.0.0` | ESM ランタイム・フロントエンド依存ゼロ |

### ビルドと導入

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Desktop クライアント**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**CLI / Web プロファイル**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

クライアント再起動で即座に有効化されます。ON/OFF は DSH 標準のプラグイン管理から切り替えてください。

<img alt="05" src="../assets/route-05.svg" width="100%" />

## リポジトリ構成

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # ヘッドレス Cordis プラグイン入口（compact_context + pre-step 判定フック）
│   ├── compact.ts            # 新タスク判定（newTask）と DSH 標準 ctx.compaction.compactRegion 呼び出し
│   └── dsh.d.ts              # DSH ホスト型定義
├── benchmarks/
│   └── RESULTS.md            # 実測まとめ：なぜ「何もしない」のが概ね最善か
├── docs/                     # DSH プラグイン詳細ドキュメント
├── scripts/
│   └── build.mjs             # esbuild バックエンド単一ファイルビルド（sourcemap / UI なし）
└── cordis.patch.yml          # dsh-autocompact のみ追加、標準モジュールは無効化しない
```
