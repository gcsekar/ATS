"""The orchestration graph (LangGraph): ingest -> sub-agents in parallel -> validate and store."""
from __future__ import annotations

import logging
import operator
import uuid
import contextvars
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Annotated, Any, Callable, TypedDict

from langgraph.graph import END, START, StateGraph

from common import db, tracing
from common.env_check import env_warnings
from common.base_agent import MAX_PARALLEL, BaseAgent, PartialFailure
from common.schema import Insight, validate_insight
from common.tiers import ModelSpec, make_model, spec_for_tier, tier_for

from .judge import PROMPT as JUDGE_PROMPT, judge_run
from .payload import build_master_payload
from .registry import discover

log = logging.getLogger(__name__)


class State(TypedDict, total=False):
    run_id: str
    payload: dict[str, Any]
    insights: Annotated[list, operator.add]
    errors: Annotated[list, operator.add]
    stored: int


def new_run_id(now: datetime | None = None) -> str:
    return f"{(now or datetime.now(timezone.utc)):%Y-%m-%dT%H:%MZ}-{uuid.uuid4().hex[:4]}"


OTHER_CHARS = 700  # what an agent that reads the others' insights is given of each one's recommendation


def others_for(insights: list[dict]) -> list[dict[str, Any]]:
    """The insights of the agents that ran first, trimmed for an agent that weighs what they found (KAN-47)."""
    out = []
    for i in insights:
        ext = i.get("extensions", {})
        out.append({"agent": i["agent"], "req_id": ext.get("req_id"), "recommendation": i["recommendation"][:OTHER_CHARS], "confidence": i["confidence"],
                    "bottlenecks": ext.get("bottlenecks", [])})
    return out


def build_graph(agents: list[BaseAgent], models: dict[str, dict[str, ModelSpec | None]], model_factory: Callable[[ModelSpec], Any], db_path=None):
    """Compiles the graph. ``models`` maps agent name -> {"execution": spec, "validation": spec or None}."""
    def ingest(state: State) -> State:
        conn = db.connect_ro(db_path)
        try:
            return {"payload": build_master_payload(conn, state["run_id"])}
        finally:
            conn.close()

    def agent_node(agent: BaseAgent):
        fallback_prompt = agent.system_prompt  # the agent's built-in prompt (prompt.md), used when the database has none or is unreachable

        def node(state: State, config=None) -> State:
            m = models[agent.name]
            errors = []
            prompt = None
            try:
                conn = db.connect_ro(db_path)
                try:
                    prompt = db.load_default_prompt(conn, agent.name)
                finally:
                    conn.close()
            except Exception:  # database unreachable or an older one without prompt versions: fall back to the agent's own prompt
                log.warning("%s: default prompt not read from the database, using the built-in prompt", agent.name)
            # the base prompt IS the agent's prompt.md: use the file, which is always current, rather than the database copy that is only refreshed when the Prompts screen is opened
            agent.system_prompt = fallback_prompt if (not prompt or prompt["is_base"]) else prompt["prompt"]

            def finish(insights):
                def one(i):
                    d = i.model_dump()
                    if prompt:
                        d["extensions"]["prompt_version"] = {"id": prompt["id"], "name": prompt["name"]}
                    if m["validation"]:
                        try:
                            d["extensions"]["validation"] = agent.validate(i, state["payload"], model_factory(m["validation"]), m["validation"], config)
                        except Exception as e:  # validation problems are reported, the insight is kept
                            d["extensions"]["validation"] = {"model": m["validation"].model_id, "error": f"{type(e).__name__}: {e}"}
                    return d
                with ThreadPoolExecutor(max_workers=MAX_PARALLEL) as pool:  # the independent checks run side by side, in the insights' order
                    futures = [pool.submit(contextvars.copy_context().run, one, i) for i in insights]
                    return [f.result() for f in futures]

            try:
                try:
                    payload = state["payload"]
                    if agent.uses_other_insights:  # runs after the others, and is shown what they found in this run
                        payload = {**payload, "other_insights": others_for(state.get("insights", []))}
                    insights = agent.run(payload, state["run_id"], model_factory(m["execution"]), m["execution"], config, db_path=db_path)
                except PartialFailure as p:  # some insights were produced; keep them and report the rest
                    insights, errors = p.insights, [{"agent": agent.name, "error": err} for err in p.errors]
                return {"insights": finish(insights), "errors": errors}
            except Exception as e:  # one failing agent must not stop the run
                return {"errors": [{"agent": agent.name, "error": f"{type(e).__name__}: {e}"}]}
        return node

    def finalize(state: State) -> State:
        valid, errors = [], []
        for obj in state.get("insights", []):
            try:
                valid.append(validate_insight(obj))  # the shared contract is enforced before anything is stored
            except ValueError as e:
                errors.append({"agent": obj.get("agent", "?") if isinstance(obj, dict) else "?", "error": f"invalid insight: {e}"})
        conn = db.connect_rw(db_path)
        try:
            stored = db.save_insights(conn, valid)
        finally:
            conn.close()
        return {"stored": stored, "errors": errors}

    def judge(state: State, config=None) -> State:
        """Run-level judgment of the consolidated insights (KAN-35), by the model chosen for "orchestrator" in Agent Configuration."""
        run_id = state["run_id"]
        try:
            conn = db.connect_rw(db_path)
            try:
                insights = db.load_run_insights(conn, run_id)
                if not insights:
                    db.save_run_analysis(conn, run_id, "skipped", None, None, "no insights to judge")
                    return {}
                spec = judge_spec(conn)
                prompt = None
                try:
                    prompt = db.load_default_prompt(conn, "orchestrator")
                except Exception:
                    log.warning("orchestrator: default prompt not read from the database, using the built-in prompt")
            finally:
                conn.close()
            analysis = judge_run(insights, state["payload"], model_factory(spec), spec, JUDGE_PROMPT if (not prompt or prompt["is_base"]) else prompt["prompt"], config)
            if prompt:
                analysis["prompt_version"] = {"id": prompt["id"], "name": prompt["name"]}
            conn = db.connect_rw(db_path)
            try:
                db.save_run_analysis(conn, run_id, "complete", spec.model_id, analysis)
            finally:
                conn.close()
            return {}
        except Exception as e:  # a failing judge never drops the insights; the run is reported as partial
            log.warning("orchestrator judge failed: %s", e)
            conn = db.connect_rw(db_path)
            try:
                db.save_run_analysis(conn, run_id, "failed", None, None, f"{type(e).__name__}: {e}")
            finally:
                conn.close()
            return {"errors": [{"agent": "orchestrator", "error": f"run judgment failed: {type(e).__name__}: {e}"}]}

    g = StateGraph(State)
    g.add_node("ingest", ingest)
    g.add_node("finalize", finalize)
    g.add_node("judge", judge)
    g.add_edge(START, "ingest")
    first = [a for a in agents if not a.uses_other_insights]
    later = [a for a in agents if a.uses_other_insights]  # these wait for every agent in ``first`` to finish
    for a in agents:
        g.add_node(f"agent_{a.name}", agent_node(a))
    for a in first:
        g.add_edge("ingest", f"agent_{a.name}")
        if not later:
            g.add_edge(f"agent_{a.name}", "finalize")
    for a in later:
        g.add_edge([f"agent_{x.name}" for x in first] if first else "ingest", f"agent_{a.name}")
        g.add_edge(f"agent_{a.name}", "finalize")
    if not agents:
        g.add_edge("ingest", "finalize")
    g.add_edge("finalize", "judge")
    g.add_edge("judge", END)
    return g.compile()


def judge_spec(conn) -> ModelSpec:
    """The model that judges a run: the Orchestrator's LLM in Agent Configuration, else the medium tier."""
    configured = db.load_agent_models(conn).get("orchestrator", {})
    return configured.get("validation") or configured.get("execution") or spec_for_tier(tier_for("orchestrator", None, "medium"), db.load_pricing(conn), db.load_tier_models(conn))


def choose_models(agents: list[BaseAgent], cli_tiers: dict[str, str] | None, conn) -> tuple[dict, dict]:
    """Per agent: --tier override > Settings > Agents > Configuration > AGENT_TIER_<NAME> / the agent's default tier."""
    pricing, configured, tier_models = db.load_pricing(conn), db.load_agent_models(conn), db.load_tier_models(conn)
    specs, summary = {}, {}
    for a in agents:
        cfg = configured.get(a.name, {})
        if (cli_tiers or {}).get(a.name):
            ex, source = spec_for_tier(tier_for(a.name, cli_tiers, a.default_tier), pricing, tier_models), "cli"
        elif cfg.get("execution"):
            ex, source = cfg["execution"], "config"
        else:
            ex, source = spec_for_tier(tier_for(a.name, None, a.default_tier), pricing, tier_models), "tier"
        val = cfg.get("validation")
        specs[a.name] = {"execution": ex, "validation": val}
        summary[a.name] = {"execution": ex.model_id, "validation": val.model_id if val else None, "source": source}
    return specs, summary


def run(tiers: dict[str, str] | None = None, only: list[str] | None = None, db_path=None, model_factory: Callable[[ModelSpec], Any] = make_model,
        registry: dict[str, BaseAgent] | None = None, trace_mode: str | None = None) -> dict[str, Any]:
    """Runs all implemented agents (or just ``only``) over the active requisitions and stores the insights."""
    db_path = db.db_path(db_path)  # resolve the default (ATS_DB_PATH or middleware/data/ats.db) so every agent gets a real path
    registry = registry if registry is not None else discover()
    unknown = [n for n in (only or []) if n not in registry]
    if unknown:
        raise ValueError(f"unknown agent(s): {', '.join(unknown)}; available: {', '.join(registry)}")
    chosen = [a for n, a in registry.items() if not only or n in only]
    skipped = [a.name for a in chosen if not a.implemented]
    agents = [a for a in chosen if a.implemented]

    run_id = new_run_id()
    conn = db.connect_rw(db_path)
    try:
        specs, chosen = choose_models(agents, tiers, conn)
        judge_model = judge_spec(conn)
        warnings = env_warnings({**{a.name: (specs[a.name]["execution"], specs[a.name]["validation"]) for a in agents}, "orchestrator": (judge_model,)}) if agents else []
        for w in warnings:
            log.warning("%s", w)  # before any model is called, so a missing key is not found out halfway through the run
        chosen["orchestrator"] = {"execution": None, "validation": judge_model.model_id, "source": "config" if db.load_agent_models(conn).get("orchestrator", {}).get("validation") else "tier"}
        trace_mode = trace_mode or db.load_trace_mode(conn)  # Settings > Agents > Configuration; --trace overrides it for one run
        db.start_run(conn, run_id, datetime.now(timezone.utc).isoformat(), chosen)
    finally:
        conn.close()
    status, errors, stored, req_count = "failed", [], 0, 0
    traced = tracing.configure(trace_mode)
    try:
        graph = build_graph(agents, specs, model_factory, db_path)
        final = graph.invoke({"run_id": run_id, "insights": [], "errors": []},
                             config={"run_name": f"orchestrator {run_id}", "tags": ["ats-agents", run_id], "metadata": {"run_id": run_id, "models": chosen, "trace_mode": trace_mode}})
        errors, stored, req_count = final.get("errors", []), final.get("stored", 0), len(final["payload"]["requisitions"])
        status = "partial" if errors else "completed"
    except Exception as e:
        errors = [{"agent": "orchestrator", "error": f"{type(e).__name__}: {e}"}]
        raise
    finally:
        conn = db.connect_rw(db_path)
        try:
            db.finish_run(conn, run_id, datetime.now(timezone.utc).isoformat(), status, req_count, errors)
        finally:
            conn.close()
    conn = db.connect_ro(db_path)
    try:
        row = conn.execute("SELECT status FROM run_analysis WHERE run_id = ?", (run_id,)).fetchone()
    finally:
        conn.close()
    return {"run_id": run_id, "status": status, "run_analysis": row["status"] if row else None, "requisitions": req_count, "insights_stored": stored, "models": chosen, "tracing": {"enabled": traced, "mode": trace_mode if traced else None}, "skipped_not_implemented": skipped, "warnings": warnings, "errors": errors}
