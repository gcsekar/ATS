"""Keeps personal data out of anything sent to a model (KAN-28)."""
from __future__ import annotations

import re

EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
PHONE = re.compile(r"(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w])")


def scrub(text: str | None, full_name: str) -> str | None:
    """Keeps free text free of PII (KAN-28): the candidate's full name becomes the first name (a first-name
    reference is fine), a lone surname becomes "the candidate", and e-mail addresses and phone numbers are removed."""
    if not text:
        return text
    parts = full_name.split()
    if len(parts) > 1:
        text = re.sub(rf"\b{re.escape(full_name)}\b", parts[0], text, flags=re.IGNORECASE)
        for surname in parts[1:]:
            if len(surname) > 1:
                text = re.sub(rf"\b{re.escape(surname)}\b", "the candidate", text)
    return PHONE.sub("[phone removed]", EMAIL.sub("[email removed]", text))
