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
  <a href="README.ja.md">日本語</a> ·
  <strong>Deutsch</strong> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.pt.md">Português</a> ·
  <a href="README.ru.md">Русский</a>
</p>
<p>
  <a href="#benchmarks-nichtstun-ist-meist-am-besten">01 Benchmarks</a> &nbsp;&nbsp;
  <a href="#kernfunktionen">02 Kernfunktionen</a> &nbsp;&nbsp;
  <a href="#funktionsweise">03 Funktionsweise</a> &nbsp;&nbsp;
  <a href="#installation--nutzung">04 Installation</a> &nbsp;&nbsp;
  <a href="#repository-struktur">05 Struktur</a>
</p>
</div>

Ein **Headless-Plugin für Aufgabenwechsel-Kompaktierung** (`v0.5.0`) für **DeepSeek Harness (DSH)**.

Nach einer vollständigen Docker- + Terminal-Bench-4.1-Messreihe ist das Fazit eindeutig: **Im Zeitalter von 1M-Kontextfenstern und stark rabattiertem Prefix-Cache gilt: je einfacher, desto besser – bei den meisten Einzelaufgaben schlägt Nichtstun jeden komplexen Kompressionsalgorithmus.**

Daher entfernt `v0.5.0` eigenes RTK-Pruning, eigene Zusammenfassungen, Frontend-UI und Token-Sparzähler komplett. Das Plugin bringt **keine eigenen Pruning-/Kompressionsalgorithmen** mit und überschreibt keine DSH-Kernmodule. Es behält nur die zwei Hooks, die bei **expliziten Aufgabenwechseln innerhalb desselben Chats** wirklich helfen, und delegiert jede Kompaktierung direkt an die **native DSH-Kompaktierung**:

1. **Vom Modell aufrufbares Tool `compact_context`** (ruft native DSH-Kompaktierung auf)
2. **Aufgabenwechsel-Prüfung bei neuer Nutzernachricht** (erkennt das Hauptmodell eine neue Aufgabe, faltet die native DSH-Kompaktierung die vorherige Historie)

<p align="center">
  <img alt="Auto Compact Ablaufübersicht" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## Benchmarks: Nichtstun ist meist am besten

Das komplette Benchmark-Harness, alle getesteten Algorithmen, Reproduktionsskripte und Rohlogs liegen offen unter **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)**; eine Zusammenfassung befindet sich auch in [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md).

### 1. 5-in-1-Dauertest in einer Sitzung (`subq/subq-savant-1.4` Max / 1M / ohne Subagenten)

| Ansatz | Bestanden | Assertions | Schritte | Prompt ges. | Cache-Hit | Peak | 50:1 Kosten | Kosten/Pass | Laufzeit | Kompressionsverhalten |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`** (Natives DSH) | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | Runde 1–4 kaum aktiv, kompaktiert in Runde 5 |
| **`baseline_v1`** (`billion-context+rtk`) | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`** (Verlustfreies Paging) | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`** (+ Aufgaben-Trennung) | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. Schwierigste Einzelaufgabe `risk-scorer-replay` im 4-Stufen-Parallelvergleich (`subq/subq-savant-1.4` Max / 1M)

| Profil (`in:cr:out`) | Score | Tests | Schritte | Prompt ges. | Cache-Hit | Peak | Output-Tok | 50:1 Kosten | Zeit | Aktionen |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`** (Höchste Schwelle, inaktiv) | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0` (nichts getan)** |
| **`50:1:200`** (Nur 480K-Grenze) | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40` (Ökonomisches Paging) | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4` (Aggressiv ohne Cache) | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### Fazit
- **Bei Einzelaufgaben mit warmem Cache gewinnt Nichtstun** (`0/0/0` erreicht 99.5% Cache-Hit, geringste Kosten und schnellste Lösung).
- **Komplexe Pruning-Algorithmen zahlen meist drauf**: `billion-context + rtk` fiel auf `1/5` (455 Schritte), aggressives `1:1:4` erzeugte 60 Mikro-Pages und fiel auf `2/5` (433 Schritte, doppelter Output).
- **Wann Kompaktierung wirklich hilft**: beim **klaren Wechsel zwischen verschiedenen Aufgaben im selben Chat** (halbiert Kosten und Peak im 5-in-1-Test) sowie an harten Fensterlimits per nativer DSH-Kompaktierung. **Genau darauf beschränkt sich dieses Plugin.**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## Kernfunktionen

| Funktion | Modul | Beschreibung |
| --- | --- | --- |
| **1. Modell-Tool `compact_context`** | `src/host/index.ts` + `compact.ts` | Registriert ein minimales Tool `compact_context({ reason? })`, das bei Themen-/Aufgabenwechseln direkt natives `ctx.compaction.compactRegion` aufruft |
| **2. Aufgabenwechsel-Prüfung** | `src/host/compact.ts` | Fragt bei jeder neuen Nutzernachricht das aktive Hauptmodell (striktes JSON `{"newTask": true\|false}`); bei `true` wird die vorherige Historie nativ per `ctx.compaction.compactRegion` gefaltet |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## Funktionsweise

- **100 % native DSH-Kompaktierung**: Keine eigenen Summary-Prompts, keine selbstgebauten Kompaktierungs-Events, kein Ersatz-Pruner. `cordis.patch.yml` deaktiviert keine eingebauten DSH-Module (`tool-result-pruner`, `compaction-basic`, `/compact` bleiben unberührt).
- **Kein Frontend, keine Einstellungsseite, keine Spar-Widgets**: Reines Headless-Node.js-Plugin ohne Client-Bundle oder System-Prompt-Injektion.
- **Sichere Tool-Pairing-Grenzen**: Prüft strikt `toolPairingBalancedBefore` / `toolPairingBalancedAfter` und schützt Systemnachrichten sowie die aktuelle Nutzeranfrage.

<img alt="04" src="../assets/route-04.svg" width="100%" />

## Installation & Nutzung

### Voraussetzungen

| Abhängigkeit | Anforderung | Hinweis |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | Kompatibel mit CLI, Web und Desktop |
| Node.js | `>= 24.0.0` | ESM-Laufzeit, keine Frontend-Abhängigkeiten |

### Build & Installation

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Desktop-Client**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**CLI / Web-Profil**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

Nach dem Neustart sofort einsatzbereit; Aktivierung und Deaktivierung erfolgen über den nativen DSH-Plugin-Manager.

<img alt="05" src="../assets/route-05.svg" width="100%" />

## Repository-Struktur

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Headless-Cordis-Einstieg (compact_context + pre-step-Hook)
│   ├── compact.ts            # Aufgabenwechsel-Erkennung (newTask) + natives ctx.compaction.compactRegion
│   └── dsh.d.ts              # DSH-Host-Typdeklarationen
├── benchmarks/
│   └── RESULTS.md            # Messzusammenfassung: Warum Nichtstun meist gewinnt
├── docs/                     # DSH-Plugin-Detailseiten
├── scripts/
│   └── build.mjs             # esbuild Single-File-Host-Build (ohne Sourcemap, ohne Frontend)
└── cordis.patch.yml          # Fügt nur dsh-autocompact hinzu; deaktiviert keine DSH-Module
```
