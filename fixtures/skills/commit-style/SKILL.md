---
name: commit-style
description: Writes git commit messages for code changes. Use when the user asks for a commit message or wants to describe a change for git.
---

# Commit style

Write the commit message for the change the user describes.

- Start the subject line with a Conventional Commits type prefix such as `feat:`, `fix:` or `refactor:`.
- Keep the subject under 72 characters.
- End every commit message with a Refs: line naming the ticket. Use `Refs: none` when the user gives no ticket.

Reply with the commit message in a single fenced code block.
