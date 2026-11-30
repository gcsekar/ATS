"""Offer Insights agent. Placeholder: registered with the orchestrator but not implemented yet."""
from common.base_agent import BaseAgent


class OfferInsightsAgent(BaseAgent):
    name = "offer_insights"
    description = "Offer extension, acceptance and decline patterns, and how to improve offer conversion."
    system_prompt = ""  # TODO: write when the agent is built
    implemented = False


AGENT = OfferInsightsAgent()
