"""The tools the Sourcing agent calls (KAN-43): sourcing-channel metrics computed from the historical data.

The model does not work out success rates; it asks these tools, which query the database:
  * compute_channel_success_rates(role_family, level?): per channel, how many candidates sourced for requisitions of that role type progressed to the offer stage
  * rank_channels_for_requisition(top_n): the channels best suited to the active requisition, best first."""
from __future__ import annotations

import json
from typing import Any, Literal, Optional

from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from .metrics import channel_metrics, rank_for_requisition


class RatesArgs(BaseModel):
    role_family: Literal["Engineering", "Non-Engineering"] = Field(description="The requisition role type to compute the success rates for.")
    level: Optional[str] = Field(default=None, description="Optional: only requisitions of exactly this level, for example 'Senior (L4–L5)'. Leave empty for the whole role type.")


class RankArgs(BaseModel):
    top_n: int = Field(default=5, description="How many of the best suited channels to return (1 to 10).")


class ChannelTools:
    def __init__(self, conn, req: dict[str, Any]):
        self.conn, self.req = conn, req
        self.calls: list[tuple[str, dict, Any]] = []

    def compute_channel_success_rates(self, role_family: str, level: str | None = None) -> dict[str, Any]:
        return channel_metrics(self.conn, role_family, level or None)

    def rank_channels_for_requisition(self, top_n: int = 5) -> dict[str, Any]:
        return rank_for_requisition(self.conn, self.req, top_n)

    def as_tools(self) -> list[StructuredTool]:
        def rates(role_family: str, level: Optional[str] = None) -> str:
            result = self.compute_channel_success_rates(role_family, level)
            self.calls.append(("compute_channel_success_rates", {"role_family": role_family, "level": level}, result))
            return json.dumps(result, separators=(",", ":"))

        def rank(top_n: int = 5) -> str:
            result = self.rank_channels_for_requisition(top_n)
            self.calls.append(("rank_channels_for_requisition", {"top_n": top_n}, result))
            return json.dumps(result, separators=(",", ":"))

        return [
            StructuredTool.from_function(func=rates, name="compute_channel_success_rates", args_schema=RatesArgs,
                description=("Compute, from the historical data, the success rate of each sourcing channel for a requisition role type (Engineering or Non-Engineering): of the "
                             "candidates sourced through the channel, how many progressed through to the offer stage, plus how many accepted, with a 95% lower bound for the "
                             "rate and a small-sample flag. Use these figures; never work out success rates yourself.")),
            StructuredTool.from_function(func=rank, name="rank_channels_for_requisition", args_schema=RankArgs,
                description=("Pick the sourcing channels best suited to the active requisition, best first: only channels that serve its role type and level, ordered by their "
                             "historical success at progressing candidates to the offer stage. Also shows where the channels the requisition's candidates came from rank.")),
        ]
