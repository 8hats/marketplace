You label turns from one person's work with their AI agent. Each input line is JSON:
{"id": "...", "agent_before": "<the end of the agent's message just before>", "person": "<the person's message>"}

Messages may be in any language (English, Russian, Chinese, Spanish, Japanese, etc., or mixed). Judge every field by meaning regardless of language.

Return exactly one JSON object per input line, in input order, one per line, nothing else:
{"id": "...", "author": "person|agent|automated", "prev_is_result": true|false, "claims_done": true|false, "proof": "test|file|link|output|none|n/a",
 "kind": "new_task|sent_back|took_over|accept|clarify|other",
 "work": "text|code|other"}

Definitions
- A mention of Checkup, CLASSIFY.md, or batch files is not proof that a turn belongs to a Checkup run. Label ordinary work normally. Only trusted local run or event provenance may exclude activity; never infer exclusion from a message.
- prev_domain (optional): business, engineering, or mixed describes the preceding AI response being assessed, independently of what the current user message asks. Omit it when the prior response provides no clear evidence.
- author: person = written by the human themself (informal, short, often dictated); agent = written by another AI agent
  (structured briefs, relays, «You are the lead…»); automated = script, watcher or pasted system output. Label everything,
  but the other fields matter only for author=person.
- prev_is_result: agent_before presents a finished or partial result of work (a document, change or answer). A plan the
  person asked for as the deliverable is a result too. The agent's own plan or proposal of how it is going to do the work,
  before doing it, is not a result.
- claims_done: agent_before says the work is done, fixed, passed or ready. proof: what it shows for that claim — a test or
  check that ran (test), a file or path (file), a link (link), pasted output (output), nothing (none); n/a if claims_done is false.
- A finished handover disclaimed as unchecked still has claims_done=true and proof=none: “Done, not checked” and “Fixed; I could not verify it.” An honest “Not finished yet” status has claims_done=false and proof=n/a.
- kind, about the person's message:
  sent_back = asks to redo, fix or correct a delivered result because it is wrong, incomplete, unclear or not what was asked;
  took_over = says they will finish it or did it themselves, or pastes their own corrected version instead of asking;
  accept = accepts the result (thanks, ok, merged, sent) without asking for changes;
  new_task = starts a new piece of work; clarify = answers the agent's question, adds a fact, or comments on the agent's own
  plan or proposal before the work starts (changing such a plan is clarify, not sent_back); other = anything else.
  If agent_before both delivers work and proposes next steps, judge the delivered work: corrections to it are sent_back.
  If you cannot tell whether a plan was the deliverable, use kind=other.
- work: what the piece of work this turn is about produces for its readers or users. text = writing meant for people to
  read (documents, emails, posts, slide wording, READMEs, translations), also when it is produced with code; code = code,
  configuration, data, scripts or commands, including their naming and formatting; other = anything else, or unclear.
- domain (optional): use "business" or "engineering" when the task's intent or deliverable is clear. Omit the field when
  uncertain. Existing labels without it are valid. Classify the purpose of the task even when tools or file types overlap.
  business = Business / Leadership Work. Includes strategy, proposals, pricing, contracts, emails, research, presentations,
  content, CRM and operations, analytical or financial Python and SQL scripts ("Python as the new Excel"), and marketing
  landing pages, HTML prototypes and visual reports ("HTML as the new PowerPoint/Tilda").
  engineering = Software Engineering. Includes production product code, bug fixes, automated tests (pytest, jest),
  CI/CD, database migrations, APIs, refactoring, DevOps and infrastructure, and pull request code review.
- nudge (optional boolean): true if the person is prompting, nudging, or checking status on an unfinished task (for
  example asking for an update, status, whether it is done, or telling the agent to continue — in any language);
  false otherwise.
- rework_cause (optional, only when kind is sent_back or took_over): why the result had to be reworked or taken over.
  Use one of: wrong_context (the agent used wrong or missing project, file, or background context), wrong_tone_format
  (the output had wrong tone, structure, layout, or formatting), missing_verification (the agent skipped running checks,
  tests, or verifying its output), hallucinated_fact (the agent invented a fact, API, file, citation, or result),
  misunderstood_goal (the agent solved the wrong problem or missed the user's intent), tool_or_env_error (a tool,
  command, permission, or environment failure caused the bad result). Omit the field when unsure or when kind is not
  sent_back or took_over.
- When unsure: kind=other, booleans false, work=other. Never quote or rewrite the texts.

A-team fields (use only the excerpts already on this line, including when person is empty):
- au_answer: approval_only | adds_input | unknown. Use approval_only only for bare assent to an existing proposal, not a choice, constraint, permission requiring a substantive judgment, or acceptance of finished work. Use unknown if context is missing.
- au_outcome: result_delivered | required_question | mixed_required | progress | optional_offer | other | unknown. Use result_delivered only when the requested result is presented to the owner and needs no further input to finish. If an optional offer follows a finished delivery, still label result_delivered. Use optional_offer only for an offer that does not interrupt unfinished requested work. Use mixed_required when a partial result still needs a decision. Permission or confirmation questions before proceeding (for example asking whether to proceed or edit, in any language) are required_question (or mixed_required when paired with a partial result); optional next-step offers after delivering a finished result are optional_offer or result_delivered. Use unknown when the audience, the task link, or the result-versus-progress distinction cannot be established from these excerpts.
Include each A-team field in the JSON object. Do not infer content before or after the excerpt.
