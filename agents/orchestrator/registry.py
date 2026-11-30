"""Finds sub-agents: every folder under agents/ with an agent.py that exposes ``AGENT``."""
from __future__ import annotations

import importlib
from pathlib import Path

from common.base_agent import BaseAgent

ROOT = Path(__file__).resolve().parent.parent
NOT_AGENTS = {"common", "orchestrator", "tests"}


def discover() -> dict[str, BaseAgent]:
    agents: dict[str, BaseAgent] = {}
    for d in sorted(ROOT.iterdir()):
        if not d.is_dir() or d.name in NOT_AGENTS or d.name.startswith((".", "_")) or not (d / "agent.py").exists():
            continue
        agent = importlib.import_module(f"{d.name}.agent").AGENT
        if not agent.name or agent.name != d.name:
            raise ValueError(f"{d.name}/agent.py: the agent's name must equal its folder name (got {agent.name!r})")
        if agent.name in agents:
            raise ValueError(f"duplicate agent name {agent.name!r}")
        agents[agent.name] = agent
    return agents
