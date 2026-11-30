"""Rejection agent. Placeholder: registered with the orchestrator but not implemented yet."""
from common.base_agent import BaseAgent


class RejectionPatternAgent(BaseAgent):
    name = "rejection_pattern"
    description = "Patterns in why candidates are rejected, by stage, role family and level, and what to change."
    system_prompt = ""  # TODO: write when the agent is built
    implemented = False


AGENT = RejectionPatternAgent()
