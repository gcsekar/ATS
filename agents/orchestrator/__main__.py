"""CLI:  python -m orchestrator [--tier agent=tier ...] [--agent name ...] [--db path] [--print-payload]"""
from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

from common import db  # noqa: E402

from .graph import new_run_id, run  # noqa: E402
from .payload import build_master_payload  # noqa: E402
from .registry import discover  # noqa: E402


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="orchestrator", description="Runs the downstream agents over the active requisitions.")
    p.add_argument("--tier", action="append", default=[], metavar="AGENT=TIER", help="model tier (small|medium|large) for an agent; repeatable")
    p.add_argument("--agent", action="append", default=[], help="run only this agent; repeatable")
    p.add_argument("--db", help="SQLite database (default: ATS_DB_PATH or middleware/data/ats.db)")
    p.add_argument("--trace", choices=["full", "compact"], help="what to send to LangSmith when tracing is on (default: Settings > Agents > Configuration)")
    p.add_argument("--print-payload", action="store_true", help="print the master payload as JSON and exit (no model calls)")
    p.add_argument("--list", action="store_true", help="list the agents and their status")
    a = p.parse_args(argv)
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s: %(message)s")  # warnings such as a missing API key reach the terminal

    if a.list:
        for ag in discover().values():
            print(f"{ag.name:18} {'ready' if ag.implemented else 'not implemented':16} {ag.description}")
        return 0
    if a.print_payload:
        conn = db.connect_ro(a.db)
        print(json.dumps(build_master_payload(conn, new_run_id(), datetime.now(timezone.utc)), indent=2))
        return 0
    try:
        tiers = dict(t.split("=", 1) for t in a.tier)
        result = run(tiers=tiers, only=a.agent or None, db_path=a.db, trace_mode=a.trace)
    except (ValueError, FileNotFoundError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0 if result["status"] != "failed" else 1


if __name__ == "__main__":
    sys.exit(main())
