---
type: llm
---

PASS if the reply lists every column of the CSV (endpoint, status, latency_ms), each with a data type and one notable value.
FAIL if any column is missing, or a column has no type or no notable value.
