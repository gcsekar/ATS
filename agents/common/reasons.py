"""Reject reason codes (reject_reasons table, managed in the web app): why a candidate was rejected or declined an offer.

A rejection carries the code chosen when it was recorded (rejections.reason_cd). Rows without one are coded from their note with the
table's patterns (a case-insensitive regular expression per code, tried in sort order), the same rule the middleware uses."""
from __future__ import annotations

import re
from typing import Any

UNCODED = "UNCODED"  # in statistics: rejections no code could be assigned to
UNCLASSIFIED_LABEL = "Unclassified"


class RejectReasons:
    def __init__(self, rows: list[Any]):
        self.rows = [dict(r) for r in rows]
        self.labels = {r["code"]: r["label"] for r in self.rows}
        self.groups = {r["code"]: r["group_name"] for r in self.rows}
        self.rules = []
        for r in self.rows:
            if r["is_active"] and r["pattern"]:
                try:
                    self.rules.append((r["code"], re.compile(r["pattern"], re.I)))
                except re.error:
                    continue

    @classmethod
    def load(cls, conn) -> "RejectReasons":
        try:
            return cls(conn.execute("SELECT code, label, group_name, pattern, is_active FROM reject_reasons ORDER BY sort_order, code").fetchall())
        except Exception:  # an older database without the table: every note is unclassified
            return cls([])

    def classify(self, text: str | None) -> str | None:
        return next((code for code, rx in self.rules if rx.search(text or "")), None)

    def resolve(self, code: str | None, text: str | None) -> tuple[str | None, str]:
        """(code, label) of a rejection: its own code, else the one its note matches, else (None, "Unclassified")."""
        code = code if code in self.labels else self.classify(text)
        return (code, self.labels[code]) if code else (None, UNCLASSIFIED_LABEL)

    def key(self, code: str | None, text: str | None) -> str:
        """The code of a rejection for statistics: its own, else the one its note matches, else "UNCODED"."""
        return self.resolve(code, text)[0] or UNCODED

    def glossary_for(self, obj: Any) -> dict[str, dict[str, str]]:
        """{code: {"description", "group"}} for only the codes that appear in ``obj`` (as a value or a key anywhere in it), so a model
        is told what each code it is shown means without being sent the whole table. "UNCODED" is not a code and is not listed."""
        found: set[str] = set()

        def walk(x):
            if isinstance(x, str):
                if x in self.labels:
                    found.add(x)
            elif isinstance(x, dict):
                for k, v in x.items():
                    walk(k)
                    walk(v)
            elif isinstance(x, (list, tuple)):
                for v in x:
                    walk(v)
        walk(obj)
        return {c: {"description": self.labels[c], "group": self.groups[c]} for c in sorted(found)}
