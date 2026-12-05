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
  <strong>Español</strong> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.pt.md">Português</a> ·
  <a href="README.ru.md">Русский</a>
</p>
<p>
  <a href="#benchmarks-no-hacer-nada-suele-ser-lo-mejor">01 Benchmarks</a> &nbsp;&nbsp;
  <a href="#funciones-principales">02 Funciones</a> &nbsp;&nbsp;
  <a href="#cómo-funciona">03 Cómo funciona</a> &nbsp;&nbsp;
  <a href="#instalación-y-uso">04 Instalación</a> &nbsp;&nbsp;
  <a href="#estructura-del-repositorio">05 Estructura</a>
</p>
</div>

Un **plugin headless de compactación por cambio de tarea** (`v0.5.0`) para **DeepSeek Harness (DSH)**.

Tras una ronda completa de benchmarks reales con Docker + Terminal-Bench 4.1, la conclusión es clara: **en la era de ventanas de 1M y alto descuento por caché de prefijo, cuanto más simple mejor: en la mayoría de sesiones de una sola tarea, no hacer nada vence a los algoritmos complejos de compresión.**

Por eso `v0.5.0` elimina la poda RTK personalizada, los resúmenes propios, la interfaz frontend y los contadores de ahorro de tokens. **No añade algoritmos de poda ni altera los módulos nativos de DSH**, y conserva solo los dos mecanismos que realmente ayudan cuando **cambias claramente de tarea dentro de una misma conversación**, delegando toda compactación al **motor nativo de DSH**:

1. **Herramienta `compact_context` para el modelo** (delega en la compactación nativa de DSH)
2. **Revisión de nueva tarea en cada mensaje del usuario** (si el modelo principal detecta una nueva tarea, pliega el historial anterior con la compactación nativa de DSH)

<p align="center">
  <img alt="Vista previa del flujo de Auto Compact" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## Benchmarks: no hacer nada suele ser lo mejor

El harness completo, todos los algoritmos evaluados, los scripts de reproducción y los logs originales están disponibles en **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)**, y un resumen completo se conserva en [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md).

### 1. Prueba continua 5-en-1 en una sola sesión (`subq/subq-savant-1.4` Max / 1M / sin subagentes)

| Enfoque | Aprobadas | Aserciones | Pasos | Prompt total | Caché | Pico | Costo 50:1 | Costo/Pass | Tiempo | Comportamiento |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`** (DSH nativo) | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | Casi inactivo en turnos 1–4; compacta en turno 5 |
| **`baseline_v1`** (`billion-context+rtk`) | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`** (Paginación sin pérdida) | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`** (+ aislamiento de tareas) | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. Tarea individual más difícil `risk-scorer-replay` en 4 niveles en paralelo (`subq/subq-savant-1.4` Max / 1M)

| Perfil (`in:cr:out`) | Puntaje | Tests | Pasos | Prompt total | Caché | Pico | Tokens salida | Costo 50:1 | Tiempo | Operaciones |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`** (Umbral máximo, sin activar) | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0` (no hizo nada)** |
| **`50:1:200`** (Solo guarda 480K) | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40` (Paginación económica) | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4` (Agresivo sin caché) | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### Conclusiones clave
- **En tareas individuales con caché caliente, no hacer nada gana** (`0/0/0` logra 99.5% de caché, menor costo y máxima velocidad).
- **Los algoritmos sofisticados suelen empeorar el resultado**: `billion-context + rtk` cayó a `1/5` (455 pasos) y `1:1:4` disparó 60 micro-paginaciones bajando a `2/5` (433 pasos y el doble de salida).
- **Cuándo sí sirve compactar**: al **cambiar explícitamente de tarea dentro de una misma conversación** (reduce casi a la mitad costo y pico en 5-en-1) o al acercarse al límite de ventana con la compactación nativa de DSH. **Por eso este plugin solo atiende cambios de tarea.**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## Funciones principales

| Función | Módulo | Descripción |
| --- | --- | --- |
| **1. Herramienta `compact_context`** | `src/host/index.ts` + `compact.ts` | Registra una herramienta mínima `compact_context({ reason? })` que llama directamente a `ctx.compaction.compactRegion` de DSH al terminar una tarea o cambiar de tema |
| **2. Revisión de nueva tarea** | `src/host/compact.ts` | En cada nuevo mensaje del usuario, consulta al modelo principal (`{"newTask": true\|false}`); si es `true`, pliega el historial previo con `ctx.compaction.compactRegion` antes de responder |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## Cómo funciona

- **100 % compactación nativa de DSH**: Sin prompts de resumen propios ni reemplazo del podador de herramientas. `cordis.patch.yml` no desactiva ningún módulo nativo (`tool-result-pruner`, `compaction-basic` y `/compact` permanecen intactos).
- **Sin frontend, sin página de ajustes, sin estadísticas de ahorro**: Plugin Node.js headless puro, sin bundles de cliente ni inyección en el System Prompt.
- **Límites seguros de pares de herramientas**: Valida estrictamente `toolPairingBalancedBefore` / `toolPairingBalancedAfter` protegiendo los mensajes del sistema y el turno actual.

<img alt="04" src="../assets/route-04.svg" width="100%" />

## Instalación y uso

### Requisitos

| Dependencia | Requisito | Notas |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | Compatible con CLI, Web y Desktop |
| Node.js | `>= 24.0.0` | Entorno ESM, cero dependencias frontend |

### Compilación e instalación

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

Reinicia el cliente y queda listo; puedes activarlo o desactivarlo desde el gestor nativo de plugins de DSH.

<img alt="05" src="../assets/route-05.svg" width="100%" />

## Estructura del repositorio

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Entrada Cordis headless (compact_context + hook pre-step)
│   ├── compact.ts            # Detector de nueva tarea (newTask) + llamada nativa ctx.compaction.compactRegion
│   └── dsh.d.ts              # Declaraciones de tipos del host DSH
├── benchmarks/
│   └── RESULTS.md            # Resumen de pruebas: por qué no hacer nada suele ser lo mejor
├── docs/                     # Documentación de detalle para DSH
├── scripts/
│   └── build.mjs             # Build de un solo archivo con esbuild (sin sourcemap ni frontend)
└── cordis.patch.yml          # Solo registra dsh-autocompact; no desactiva módulos nativos
```
