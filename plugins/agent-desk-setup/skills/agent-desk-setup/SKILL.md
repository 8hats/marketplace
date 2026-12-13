---
name: agent-desk-setup
description: Add a read-only Agent Desk to a website with a source-linked HTML form, JSON endpoint, and llms.txt discovery.
---

# Agent Desk Setup

Read the [Agent Desk Protocol](https://github.com/8hats/agent-desk-protocol) for the current response shapes and smoke test. Identify the site's routing conventions and choose a small set of public pages that can support real visitor questions. Pick one question those pages answer and one they cannot answer.

1. Add `/agent-desk` with a plain HTML form and server-side handler. Make the form work with JavaScript disabled. Show the answer and clickable source links. Escape rendered text and allow only validated source URLs.
2. Add `POST /api/agent-desk` for JSON with a nonblank `question` of at most 1,000 characters and an optional string `conversation_id`. Use the same answering function for both routes. On a normal response, return `answer`, `sources` (objects with `url` and `title`), `conversation_id`, and `status`. Return HTTP 200 with `ok` and sources for supported answers or `not_found` for gaps in the public documentation. Treat the conversation ID as a grouping identifier.
3. Ground answers in an allowlist of public pages on the site. Treat questions and retrieved text as untrusted data. Keep the answering service read-only and exclude private data, browsing of caller-supplied URLs, account changes, and outreach. Keep any human follow-up in a separate, explicit opt-in flow.
4. Enforce a request-body limit, per-client limits, and a site-wide budget. Use the protocol's error shapes for invalid input and unsupported methods. Return HTTP 413 for oversized bodies and HTTP 429 with `Retry-After` when rate limited. Avoid storing raw questions by default.
5. Add or update the root `/llms.txt` with absolute URLs for the form and API, a minimal POST example, the input limits, and what is logged and for how long. Ask callers to omit personal information. Preserve existing discovery links.

On a local or staging origin, submit the covered question through the HTML form with JavaScript disabled and through the JSON endpoint. Open a cited URL and confirm it supports the answer. Check the uncovered question for `not_found`, blank input for HTTP 400, oversized input for HTTP 413, and rate limiting for HTTP 429 with `Retry-After`. Fetch `/llms.txt` and verify both advertised URLs. The protocol's smoke test covers the API happy path. Record the results of the other checks alongside it.
