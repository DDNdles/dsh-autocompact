"""Official Harbor BaseInstalledAgent adapter for DeepSeek Harness (DSH).

Runs real Linux `@deepseek-ai/dsh` headless directly inside each Terminal-Bench 4.1
Docker task container, strictly targeting USTC/deepseek-flash via the host Magpie
gateway (http://host.docker.internal:3425/v1), and switching cleanly between:
  - dsh_native  : Stock DSH built-in tool-result-pruner + compaction-basic
  - baseline_v1 : Original `billion-context@0.1.218` native DSH plugin + original `rtk@1.3.0`
                  (also accepted as `billion_rtk`)
  - candidate   : Stock disabled; mounts research/dsh-plugin (DSH_RESEARCH_ENGINE=candidate)
"""

from __future__ import annotations

import json
import shlex
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Literal, override

from pydantic import Field

from harbor.agents.capabilities import AgentCapabilities
from harbor.agents.installed.base import BaseInstalledAgent, with_prompt_template
from harbor.agents.options import InstalledAgentOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

_DSH_BIN = "/opt/dsh-runtime/bin/dsh"
_RTK_BIN = "/opt/dsh-runtime/bin/rtk"
_DSH_HOME = "/logs/agent/dsh-home"
_DSH_TRACE = "/logs/agent/plugin-trace.jsonl"
_DSH_STDOUT = "/logs/agent/dsh-stdout.jsonl"
_DSH_STDERR = "/logs/agent/dsh-stderr.log"
_DSH_EXIT_META = "/logs/agent/dsh-exit.json"
_RESEARCH_LINK_DIR = "/tmp/dsh-research"


class DshOptions(InstalledAgentOptions):
    engine: Literal["dsh_native", "baseline_v1", "billion_rtk", "candidate"] = Field(
        default="candidate",
        description="Compaction engine to run inside DSH.",
    )
    base_url: str = Field(
        default="http://host.docker.internal:3425/v1",
        description="OpenAI-compatible gateway URL reachable from the task container.",
    )
    api_key: str = Field(
        default="magpie",
        description="Gateway API key.",
    )
    model: str = Field(
        default="USTC/deepseek-flash",
        description="Model ID served by the gateway (locked to USTC/deepseek-flash).",
    )


class DshAgent(BaseInstalledAgent):
    capabilities = AgentCapabilities(base_url=True)
    options_model = DshOptions
    options: DshOptions

    @staticmethod
    @override
    def name() -> str:
        return "dsh"

    @override
    def get_version_command(self) -> str | None:
        return f"{_DSH_BIN} --version"

    @override
    def parse_version(self, stdout: str) -> str:
        lines = [line.strip() for line in stdout.splitlines() if line.strip()]
        return lines[-1] if lines else "unknown"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        cmd = (
            f"test -x {_DSH_BIN} && "
            f"test -x {_RTK_BIN} && "
            f"rm -rf {_RESEARCH_LINK_DIR} && "
            f"mkdir -p {_RESEARCH_LINK_DIR} && "
            f"ln -s /opt/dsh-runtime/pkg/node_modules {_RESEARCH_LINK_DIR}/node_modules && "
            f"cp -a /opt/dsh-research/dsh-plugin {_RESEARCH_LINK_DIR}/dsh-plugin && "
            f"cp -a /opt/dsh-research/lib {_RESEARCH_LINK_DIR}/lib && "
            f"{_DSH_BIN} --version && {_RTK_BIN} --version"
        )
        await self.exec_as_root(environment, cmd)

    @override
    async def configure(self, environment: BaseEnvironment) -> None:
        engine = self.options.engine
        base_url = self.options.base_url
        model = self.options.model

        await self.exec_as_root(
            environment,
            f"mkdir -p {_DSH_HOME} /logs/agent/bili-home && chmod 777 {_DSH_HOME} /logs/agent/bili-home",
        )

        settings_yaml = "\n".join(
            [
                "llm-pi-ai:",
                "  providers:",
                "    magpie:",
                "      displayName: Magpie",
                "      apiKeyEnv: MAGPIE_GATEWAY_KEY",
                "      api: openai-completions",
                f"      baseURL: {base_url}",
                "      models:",
                f"        - id: {model}",
                "          name: DeepSeek Flash (USTC)",
                "          contextWindow: 1000000",
                "          maxTokens: 393216",
                "          input: [text, image]",
                "          reasoningEfforts:",
                "            low: low",
                "            high: high",
                "            max: max",
                "      streamIdleTimeoutMs: 600000",
                "",
            ]
        )

        patch_lines = [
            "- id: agent-default-model",
            "  config:",
            "    provider: magpie",
            f"    model: {model}",
            "- id: session-title-llm",
            "  disabled: true",
            "- id: session-telemetry-otel",
            "  disabled: true",
        ]

        if engine in ("baseline_v1", "billion_rtk"):
            # Authentic upstream billion-context@0.1.218 native DSH plugin
            # (matches billion-context/dsh.bundle.patch.yml) + authentic rtk@1.3.0 hook.
            patch_lines.extend(
                [
                    "- id: compaction-basic",
                    "  config:",
                    "    auto: false",
                    "- id: command-compact",
                    "  disabled: true",
                    "- insert:",
                    "    - id: bili-native",
                    '      name: "file:///opt/dsh-runtime/pkg/node_modules/billion-context/dist/agent/dsh-native.js"',
                    "    - id: bili-compaction-gate",
                    '      name: "file:///opt/dsh-runtime/pkg/node_modules/billion-context/dist/agent/dsh-compaction-gate.js"',
                    "    - id: rtk-original-hook",
                    f'      name: "file://{_RESEARCH_LINK_DIR}/dsh-plugin/rtk-hook.mjs"',
                ]
            )
        elif engine == "candidate":
            patch_lines.extend(
                [
                    "- id: tool-result-pruner",
                    "  disabled: true",
                    "- id: compaction-basic",
                    "  disabled: true",
                    "- id: command-compact",
                    "  disabled: true",
                    "- insert:",
                    "    - id: dsh-research-compactor",
                    f'      name: "file://{_RESEARCH_LINK_DIR}/dsh-plugin/index.mjs"',
                ]
            )
        # dsh_native keeps stock tool-result-pruner + compaction-basic intact.

        patch_yaml = "\n".join(patch_lines) + "\n"

        await self._upload_config_text(
            environment,
            content=settings_yaml,
            remote_path=f"{_DSH_HOME}/settings.yaml",
            filename="settings.yaml",
        )
        await self._upload_config_text(
            environment,
            content=patch_yaml,
            remote_path=f"{_DSH_HOME}/engine-patch.yml",
            filename="engine-patch.yml",
        )

    @with_prompt_template
    @override
    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="harbor-dsh-inst-") as td:
            inst_path = Path(td) / "instruction.txt"
            inst_path.write_text(instruction, encoding="utf-8")
            await environment.upload_file(inst_path, "/tmp/dsh-instruction.txt")

        env = {
            "DSH_HOME": _DSH_HOME,
            "MAGPIE_GATEWAY_KEY": self.options.api_key,
            "DSH_RESEARCH_ENGINE": self.options.engine,
            "DSH_RESEARCH_TRACE_FILE": _DSH_TRACE,
            "DSH_TELEMETRY_MODE": "OFF",
            "RTK_BIN": _RTK_BIN,
            "RTK_TELEMETRY_DISABLED": "1",
            "BILLION_CONTEXT_HOME": "/logs/agent/bili-home",
            "ACP_DATA_DIR": "/logs/agent/bili-home",
            "NODE_NO_WARNINGS": "1",
        }

        cmd = (
            f'export PATH="/opt/dsh-runtime/bin:/opt/dsh-runtime/node:$PATH"; '
            f"{_DSH_BIN} --profile headless "
            f"--patch {shlex.quote(_DSH_HOME + '/engine-patch.yml')} "
            "--permission-mode danger-full-access "
            "--approval-policy never "
            "--json - "
            f"< /tmp/dsh-instruction.txt > {_DSH_STDOUT} 2> {_DSH_STDERR}"
        )

        t0 = time.monotonic()
        result = await environment.exec(
            command=cmd,
            env=env,
            timeout_sec=None,
        )
        wall_sec = round(time.monotonic() - t0, 2)

        meta = {
            "engine": self.options.engine,
            "model": self.options.model,
            "return_code": result.return_code,
            "wall_sec": wall_sec,
        }
        await self._upload_config_text(
            environment,
            content=json.dumps(meta, indent=2) + "\n",
            remote_path=_DSH_EXIT_META,
            filename="dsh-exit.json",
        )

        self._populate_context_from_logs(context, meta)

        if result.return_code != 0:
            stderr_tail = ""
            stderr_file = self.logs_dir / "dsh-stderr.log"
            if stderr_file.exists():
                stderr_tail = stderr_file.read_text(encoding="utf-8", errors="replace")[-1200:]
            self.logger.warning(
                f"DSH exited with code {result.return_code} (engine={self.options.engine}, "
                f"wall={wall_sec}s): {stderr_tail}"
            )

    def _populate_context_from_logs(
        self, context: AgentContext, meta: dict[str, object]
    ) -> None:
        parser_script = Path(__file__).resolve().parent / "parse_dsh_logs.mjs"
        if not parser_script.exists():
            context.metadata = dict(meta)
            return

        try:
            proc = subprocess.run(
                ["node", str(parser_script), str(self.logs_dir)],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                parsed = json.loads(proc.stdout)
                context.n_input_tokens = int(parsed.get("totalPromptTokens", 0))
                context.n_cache_tokens = int(parsed.get("totalCachedTokens", 0))
                context.n_output_tokens = int(parsed.get("totalCompletionTokens", 0))
                context.cost_usd = float(parsed.get("realUsd", 0.0))
                context.metadata = {**meta, **parsed}
                return
        except Exception as exc:
            self.logger.warning(f"Failed to parse DSH session logs: {exc}")

        context.metadata = dict(meta)
