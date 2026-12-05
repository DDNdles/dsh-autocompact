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
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <strong>Français</strong> ·
  <a href="README.pt.md">Português</a> ·
  <a href="README.ru.md">Русский</a>
</p>
<p>
  <a href="#benchmarks--ne-rien-faire-est-souvent-le-meilleur-choix">01 Benchmarks</a> &nbsp;&nbsp;
  <a href="#fonctionnalités-clés">02 Fonctionnalités</a> &nbsp;&nbsp;
  <a href="#fonctionnement">03 Fonctionnement</a> &nbsp;&nbsp;
  <a href="#installation-et-utilisation">04 Installation</a> &nbsp;&nbsp;
  <a href="#structure-du-dépôt">05 Structure</a>
</p>
</div>

Un **plugin headless de compactage lors des changements de tâche** (`v0.5.0`) pour **DeepSeek Harness (DSH)**.

Après une campagne complète de benchmarks Docker + Terminal-Bench 4.1, le constat est clair : **à l'ère des fenêtres 1M et du cache de préfixe fortement remisé, plus c'est simple, mieux c'est — sur la majorité des sessions mono-tâche, ne rien faire surclasse les algorithmes complexes.**

En conséquence, `v0.5.0` supprime totalement l'élagage RTK personnalisé, les résumeurs maison, l'interface frontend et le compteur d'économie de tokens. **Aucun algorithme de compression supplémentaire, aucune surcharge des modules natifs DSH** : le plugin ne garde que les deux mécanismes utiles lors d'un **changement explicite de tâche dans une même conversation**, en déléguant intégralement le compactage au **moteur natif de DSH** :

1. **Outil `compact_context` appelable par le modèle** (délègue au compactage natif DSH)
2. **Détection de nouvelle tâche sur chaque message utilisateur** (si le modèle principal détecte une nouvelle tâche, replie l'historique via le compactage natif DSH)

<p align="center">
  <img alt="Aperçu du fonctionnement d'Auto Compact" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## Benchmarks : ne rien faire est souvent le meilleur choix

Le banc complet, tous les algorithmes testés, les scripts de reproduction et les journaux bruts sont publiés sur **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)** ; un récapitulatif complet figure également dans [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md).

### 1. Stress-test continu 5-en-1 sur une seule session (`subq/subq-savant-1.4` Max / 1M / sans sous-agents)

| Approche | Réussites | Assertions | Étapes | Prompt total | Cache | Pic | Coût 50:1 | Coût/Pass | Durée | Comportement |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`** (DSH natif) | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | Quasi inactif tours 1–4, compacte au tour 5 |
| **`baseline_v1`** (`billion-context+rtk`) | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`** (Pagination sans perte) | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`** (+ isolation de tâche) | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. Tâche unique la plus difficile `risk-scorer-replay` sur 4 niveaux en parallèle (`subq/subq-savant-1.4` Max / 1M)

| Profil (`in:cr:out`) | Score | Tests | Étapes | Prompt total | Cache | Pic | Tokens sortie | Coût 50:1 | Durée | Opérations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`** (Seuil max, jamais déclenché) | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0` (rien fait)** |
| **`50:1:200`** (Garde 480K uniquement) | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40` (Pagination économique) | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4` (Agressif sans cache) | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### En résumé
- **Tâche unique, cache chaud, loin de la limite : ne rien faire gagne** (`0/0/0` atteint 99.5% de cache, coût minimal et raisonnement ininterrompu).
- **Les algorithmes sophistiqués se retournent souvent contre vous** : `billion-context + rtk` chute à `1/5` (455 étapes) et `1:1:4` déclenche 60 micro-paginations pour finir à `2/5` (433 étapes, sortie doublée).
- **Quand le compactage aide vraiment** : lors d'un **changement clair de tâche au sein d'un même fil** (coût et pic presque divisés par deux en 5-en-1), et près de la limite de fenêtre via le compactage natif DSH. **C'est l'unique rôle de ce plugin.**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## Fonctionnalités clés

| Fonctionnalité | Module | Description |
| --- | --- | --- |
| **1. Outil `compact_context`** | `src/host/index.ts` + `compact.ts` | Expose un outil minimal `compact_context({ reason? })` appelant directement `ctx.compaction.compactRegion` de DSH en fin de tâche ou lors d'un changement de sujet |
| **2. Détection de nouvelle tâche** | `src/host/compact.ts` | À chaque nouveau message utilisateur, interroge le modèle principal (`{"newTask": true\|false}`) ; si `true`, compacte l'historique précédent via `ctx.compaction.compactRegion` avant de répondre |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## Fonctionnement

- **100 % compactage natif DSH** : Aucun prompt de résumé maison, aucun événement forgé, aucun remplacement d'élagueur. `cordis.patch.yml` ne désactive aucun module intégré (`tool-result-pruner`, `compaction-basic`, `/compact` restent intacts).
- **Zéro frontend, zéro page de paramètres, zéro widget de stats** : Backend Node.js headless pur, sans bundle client ni injection dans le System Prompt.
- **Frontières sûres d'appariement d'outils** : Vérifie strictement `toolPairingBalancedBefore` / `toolPairingBalancedAfter` tout en protégeant les messages système et le tour en cours.

<img alt="04" src="../assets/route-04.svg" width="100%" />

## Installation et utilisation

### Prérequis

| Dépendance | Exigence | Notes |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | Compatible CLI, Web et Desktop |
| Node.js | `>= 24.0.0` | Runtime ESM, zéro dépendance frontend |

### Build et installation

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Client Desktop**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**Profil CLI / Web**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

Redémarrez le client pour l'activer immédiatement ; l'activation/désactivation passe par le gestionnaire natif de plugins DSH.

<img alt="05" src="../assets/route-05.svg" width="100%" />

## Structure du dépôt

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Point d'entrée Cordis headless (compact_context + hook pre-step)
│   ├── compact.ts            # Classifieur de nouvelle tâche (newTask) + appel natif ctx.compaction.compactRegion
│   └── dsh.d.ts              # Déclarations de types hôte DSH
├── benchmarks/
│   └── RESULTS.md            # Synthèse des benchmarks : pourquoi ne rien faire gagne souvent
├── docs/                     # Pages de détail du plugin DSH
├── scripts/
│   └── build.mjs             # Build esbuild mono-fichier backend (sans sourcemap ni frontend)
└── cordis.patch.yml          # Ajoute uniquement dsh-autocompact ; ne désactive aucun module natif
```
