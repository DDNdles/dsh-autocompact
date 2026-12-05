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
  <a href="README.pt.md">Português</a> ·
  <strong>Русский</strong>
</p>
<p>
  <a href="#бенчмарки-ничего-не-делать--чаще-всего-лучше">01 Бенчмарки</a> &nbsp;&nbsp;
  <a href="#основные-возможности">02 Возможности</a> &nbsp;&nbsp;
  <a href="#как-это-работает">03 Принцип работы</a> &nbsp;&nbsp;
  <a href="#установка-и-использование">04 Установка</a> &nbsp;&nbsp;
  <a href="#структура-репозитория">05 Структура</a>
</p>
</div>

**Headless-плагин сжатия при смене задач** (`v0.5.0`) для **DeepSeek Harness (DSH)**.

После серии реальных тестов в Docker + Terminal-Bench 4.1 вывод однозначен: **в эпоху контекстного окна 1M и больших скидок на prefix-кэш чем проще — тем лучше; для большинства однозадачных сессий «ничего не делать» побеждает сложные алгоритмы сжатия.**

Поэтому в `v0.5.0` полностью удалены кастомный RTK-прунинг, самописные суммаризаторы, фронтенд-UI и счётчик сэкономленных токенов. Плагин **не добавляет собственных алгоритмов обрезки и не отключает встроенные модули DSH**, оставляя только два хука для **явного переключения между разными задачами в одном диалоге**, с прямой передачей сжатия **нативному движку DSH**:

1. **Инструмент `compact_context` для модели** (вызывает нативное сжатие DSH)
2. **Проверка смены задачи на каждом новом сообщении пользователя** (если основная модель определяет новую задачу, нативное сжатие DSH сворачивает предыдущую историю)

<p align="center">
  <img alt="Схема работы Auto Compact" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## Бенчмарки: ничего не делать — чаще всего лучше

Полный стенд, все протестированные алгоритмы, скрипты воспроизведения и сырые логи открыты в **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)**, а сводка также сохранена в [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md).

### 1. Непрерывный тест 5-в-1 в одной сессии (`subq/subq-savant-1.4` Max / 1M / без субагентов)

| Подход | Пройдено | Проверки | Шаги | Всего Prompt | Кэш | Пик | Цена 50:1 | Цена/Pass | Время | Поведение сжатия |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`** (Нативный DSH) | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | Почти бездействует в задачах 1–4, сжимает на 5-й |
| **`baseline_v1`** (`billion-context+rtk`) | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`** (Пейджинг без потерь) | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`** (+ изоляция задач) | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. Самая сложная одиночная задача `risk-scorer-replay`: 4 уровня параллельно (`subq/subq-savant-1.4` Max / 1M)

| Профиль (`in:cr:out`) | Балл | Тесты | Шаги | Всего Prompt | Кэш | Пик | Выход Tok | Цена 50:1 | Время | Операции |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`** (Макс. порог, не сработал) | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0` (ничего не делал)** |
| **`50:1:200`** (Только порог 480K) | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40` (Эконом-пейджинг) | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4` (Агрессивно без кэша) | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### Главные выводы
- **В одиночных задачах с горячим кэшем выигрывает бездействие** (`0/0/0` даёт 99.5% попаданий в кэш, минимальную цену и скорость).
- **Сложные алгоритмы обрезки часто вредят**: `billion-context + rtk` упал до `1/5` (455 шагов), а `1:1:4` вызвал 60 микро-пейджингов и упал до `2/5` (433 шага, вдвое больше вывода).
- **Когда сжатие реально полезно**: при **явном переключении между несвязанными задачами в одном диалоге** (почти вдвое ниже цена и пик в 5-в-1) и на границе окна через нативное сжатие DSH. **Именно поэтому плагин занимается только сменой задач.**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## Основные возможности

| Возможность | Модуль | Описание |
| --- | --- | --- |
| **1. Инструмент `compact_context`** | `src/host/index.ts` + `compact.ts` | Регистрирует минимальный инструмент `compact_context({ reason? })`, вызывающий нативный `ctx.compaction.compactRegion` при завершении задачи или смене темы |
| **2. Проверка новой задачи** | `src/host/compact.ts` | На каждом новом сообщении спрашивает основную модель (`{"newTask": true\|false}`); при `true` сворачивает прошлую историю через `ctx.compaction.compactRegion` до ответа |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## Как это работает

- **100% нативное сжатие DSH**: Без собственных промптов суммаризации и подмены прунера. `cordis.patch.yml` не отключает встроенные модули (`tool-result-pruner`, `compaction-basic` и `/compact` полностью сохраняются).
- **Ноль фронтенда, настроек и виджетов экономии**: Чистый headless-бэкенд на Node.js без клиентских бандлов и инъекций в System Prompt.
- **Безопасные границы вызовов инструментов**: Строго проверяются `toolPairingBalancedBefore` / `toolPairingBalancedAfter`, системные сообщения и текущий ход защищены.

<img alt="04" src="../assets/route-04.svg" width="100%" />

## Установка и использование

### Требования

| Зависимость | Требование | Примечание |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | Поддерживает CLI, Web и Desktop |
| Node.js | `>= 24.0.0` | ESM-рантайм, ноль фронтенд-зависимостей |

### Сборка и установка

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Desktop-клиент**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**Профиль CLI / Web**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

Перезапустите клиент — плагин сразу готов к работе; включение и отключение через стандартный менеджер плагинов DSH.

<img alt="05" src="../assets/route-05.svg" width="100%" />

## Структура репозитория

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Headless-точка входа Cordis (compact_context + pre-step хук)
│   ├── compact.ts            # Классификатор новой задачи (newTask) + вызов нативного ctx.compaction.compactRegion
│   └── dsh.d.ts              # Декларации типов хоста DSH
├── benchmarks/
│   └── RESULTS.md            # Сводка тестов: почему обычно лучше ничего не делать
├── docs/                     # Документация карточки плагина DSH
├── scripts/
│   └── build.mjs             # Сборка бэкенда в один файл через esbuild (без sourcemap и UI)
└── cordis.patch.yml          # Подключает только dsh-autocompact, не отключая встроенные модули
```
