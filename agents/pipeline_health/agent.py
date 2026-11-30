"""Pipeline Health agent. Placeholder: registered with the orchestrator but not implemented yet."""
from common.base_agent import BaseAgent


class PipelineHealthAgent(BaseAgent):
    name = "pipeline_health"
    description = "Overall pipeline health: stage distribution, SLA adherence and risk of missing target close dates."
    system_prompt = ""  # TODO: write when the agent is built
    implemented = False


AGENT = PipelineHealthAgent()
