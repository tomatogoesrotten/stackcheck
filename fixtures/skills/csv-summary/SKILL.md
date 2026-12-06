---
name: csv-summary
description: Summarises CSV data pasted into the conversation. Use when the user pastes comma-separated rows and asks what is in them.
---

# CSV summary

Summarise the CSV the user pasted.

- Start the reply with a line of the form `Rows: <count>`, counting data rows only, not the header.
- Then list each column with its type and one notable value.
