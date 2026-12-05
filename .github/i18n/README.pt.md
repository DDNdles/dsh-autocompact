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
  <a href="README.fr.md">Français</a> ·
  <strong>Português</strong> ·
  <a href="README.ru.md">Русский</a>
</p>
<p>
  <a href="#benchmarks-não-fazer-nada-costuma-ser-o-melhor">01 Benchmarks</a> &nbsp;&nbsp;
  <a href="#recursos-principais">02 Recursos</a> &nbsp;&nbsp;
  <a href="#como-funciona">03 Como funciona</a> &nbsp;&nbsp;
  <a href="#instalação-e-uso">04 Instalação</a> &nbsp;&nbsp;
  <a href="#estrutura-do-repositório">05 Estrutura</a>
</p>
</div>

Um **plugin headless de compactação na troca de tarefas** (`v0.5.0`) para **DeepSeek Harness (DSH)**.

Após uma bateria completa de testes com Docker + Terminal-Bench 4.1, a conclusão é direta: **na era de janelas de 1M e alto desconto de prefix cache, quanto mais simples melhor — na maioria das sessões de tarefa única, não fazer nada supera algoritmos complexos de compressão.**

Por isso, a `v0.5.0` remove totalmente a poda RTK customizada, resumos próprios, frontend e estatísticas de economia de tokens. **Sem algoritmos próprios de poda e sem sobrescrever módulos nativos do DSH**, mantendo apenas os dois recursos que realmente ajudam ao **alternar explicitamente entre tarefas distintas na mesma conversa**, delegando toda compactação ao **motor nativo do DSH**:

1. **Ferramenta `compact_context` para o modelo** (aciona a compactação nativa do DSH)
2. **Revisão de nova tarefa a cada mensagem do usuário** (quando o modelo principal detecta nova tarefa, dobra o histórico anterior via compactação nativa do DSH)

<p align="center">
  <img alt="Prévia do fluxo do Auto Compact" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## Benchmarks: não fazer nada costuma ser o melhor

O harness completo, todos os algoritmos testados, scripts de reprodução e logs brutos estão em **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)**; um resumo completo também está em [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md).

### 1. Teste contínuo 5-em-1 em sessão única (`subq/subq-savant-1.4` Max / 1M / sem subagentes)

| Abordagem | Aprovadas | Asserções | Passos | Prompt total | Cache | Pico | Custo 50:1 | Custo/Pass | Tempo | Comportamento |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`** (DSH nativo) | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | Quase inativo turnos 1–4; compacta no turno 5 |
| **`baseline_v1`** (`billion-context+rtk`) | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`** (Paginação sem perda) | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`** (+ isolamento de tarefas) | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. Tarefa única mais difícil `risk-scorer-replay` em 4 níveis paralelos (`subq/subq-savant-1.4` Max / 1M)

| Perfil (`in:cr:out`) | Nota | Testes | Passos | Prompt total | Cache | Pico | Tokens saída | Custo 50:1 | Tempo | Operações |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`** (Limiar máximo, inativo) | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0` (nada feito)** |
| **`50:1:200`** (Só guarda 480K) | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40` (Paginação econômica) | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4` (Agressivo sem cache) | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### Principais conclusões
- **Tarefa única com cache quente: não fazer nada vence** (`0/0/0` obtém 99.5% de cache, menor custo e maior velocidade).
- **Algoritmos elaborados costumam sair pela culatra**: `billion-context + rtk` caiu para `1/5` (455 passos) e `1:1:4` gerou 60 micro-paginações caindo para `2/5` (433 passos e saída dobrada).
- **Quando compactar ajuda de verdade**: ao **trocar explicitamente de tarefa dentro de uma mesma conversa** (quase metade do custo e do pico no 5-em-1) e perto do limite da janela via compactação nativa do DSH. **Por isso este plugin foca apenas na troca de tarefas.**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## Recursos principais

| Recurso | Módulo | Descrição |
| --- | --- | --- |
| **1. Ferramenta `compact_context`** | `src/host/index.ts` + `compact.ts` | Registra uma ferramenta minimalista `compact_context({ reason? })` que chama diretamente `ctx.compaction.compactRegion` do DSH ao concluir uma tarefa ou trocar de assunto |
| **2. Revisão de nova tarefa** | `src/host/compact.ts` | A cada nova mensagem do usuário, consulta o modelo principal (`{"newTask": true\|false}`); se `true`, compacta o histórico anterior com `ctx.compaction.compactRegion` antes de responder |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## Como funciona

- **100% compactação nativa do DSH**: Sem prompts próprios de resumo nem substituição do podador de ferramentas. `cordis.patch.yml` não desativa nenhum módulo nativo (`tool-result-pruner`, `compaction-basic` e `/compact` ficam intactos).
- **Zero frontend, zero página de ajustes, zero widget de economia**: Plugin backend headless puro em Node.js, sem bundles de cliente nem injeção no System Prompt.
- **Limites seguros de pareamento de ferramentas**: Valida rigorosamente `toolPairingBalancedBefore` / `toolPairingBalancedAfter`, preservando mensagens de sistema e o turno atual.

<img alt="04" src="../assets/route-04.svg" width="100%" />

## Instalação e uso

### Requisitos

| Dependência | Requisito | Notas |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | Compatível com CLI, Web e Desktop |
| Node.js | `>= 24.0.0` | Runtime ESM, zero dependências de frontend |

### Build e instalação

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Cliente Desktop**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**Perfil CLI / Web**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

Reinicie o cliente para usar imediatamente; ative ou desative pelo gerenciador nativo de plugins do DSH.

<img alt="05" src="../assets/route-05.svg" width="100%" />

## Estrutura do repositório

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Entrada Cordis headless (compact_context + hook pre-step)
│   ├── compact.ts            # Detector de nova tarefa (newTask) + chamada nativa ctx.compaction.compactRegion
│   └── dsh.d.ts              # Declarações de tipos do host DSH
├── benchmarks/
│   └── RESULTS.md            # Resumo dos benchmarks: por que não fazer nada costuma vencer
├── docs/                     # Páginas de detalhes do plugin DSH
├── scripts/
│   └── build.mjs             # Build esbuild em arquivo único backend (sem sourcemap e sem frontend)
└── cordis.patch.yml          # Insere apenas dsh-autocompact; não desativa módulos nativos
```
