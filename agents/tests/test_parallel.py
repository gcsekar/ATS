"""Requisitions are analysed up to MAX_PARALLEL at a time, in the order given, and one failing does not stop the others."""
import threading
import time

import pytest

from common import db
from common.base_agent import MAX_PARALLEL, BaseAgent, PartialFailure


class Slow(BaseAgent):
    name = "slow"
    description = "test"
    system_prompt = "x"
    peak = 0
    running = 0
    lock = threading.Lock()

    def insight_from(self, messages, run_id, llm, spec, config=None, extensions=None, prior_usage=None):
        with self.lock:
            Slow.running += 1
            Slow.peak = max(Slow.peak, Slow.running)
        time.sleep(0.2)
        with self.lock:
            Slow.running -= 1
        if extensions["req_id"] == "REQ-0003":
            raise RuntimeError("boom")
        return extensions["req_id"]


def test_parallel_ordered_and_isolated(tmp_path):
    path = tmp_path / "t.db"
    conn = db.connect_rw(path) if hasattr(db, "connect_rw") else None
    if conn is not None:
        conn.close()
    reqs = [{"req_id": f"REQ-000{i}"} for i in range(1, 8)]
    start = time.perf_counter()
    with pytest.raises(PartialFailure) as e:
        Slow().per_requisition({"requisitions": reqs}, "r1", None, None, None, path, lambda conn, req: ({}, {}))
    took = time.perf_counter() - start
    assert e.value.insights == [r["req_id"] for r in reqs if r["req_id"] != "REQ-0003"]  # input order kept, the failure skipped
    assert Slow.peak == MAX_PARALLEL  # never more than the cap at once, and the cap is reached
    assert took < 0.2 * len(reqs)  # faster than one after another
