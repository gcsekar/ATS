"""Panel Load agent. Placeholder: registered with the orchestrator but not implemented yet."""
from common.base_agent import BaseAgent


class PanelLoadAgent(BaseAgent):
    name = "panel_load"
    description = "Interviewer and panel load, availability bottlenecks and their effect on SLA delays."
    system_prompt = ""  # TODO: write when the agent is built
    implemented = False


AGENT = PanelLoadAgent()
