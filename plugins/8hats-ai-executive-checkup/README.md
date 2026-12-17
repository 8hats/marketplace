# 8Hats AI Executive Checkup

By 8Hats Lab. For founders, CEOs and other leaders who use an AI agent for work beyond code.

See how powerful your AI agent is, and how you work with it. When your AI agent can run the labelling step, you get a short report and one rule to try this week.

## How to use

Install in Claude Code:

```text
/plugin install 8hats-ai-executive-checkup --marketplace 8hats/marketplace
```

Ask your AI agent: "Run the free 8Hats AI Executive Checkup". You need Python 3.9 or newer. It takes about 10 to 20 minutes and uses your normal usage limits.

The plugin contains the Checkup program (Python, standard library only) and its instructions. It runs on your computer and installs no packages.

## What you need for a report

The report needs a labelling worker: your AI agent starts a helper, on the model set in the Checkup instructions, to sort short excerpts of your sessions. If your agent cannot run that helper, the Checkup says so, does not score the run and makes nothing up. In that case you get no report.

## What the Checkup reads, runs and sends

**Reads:** [TO BE FILLED BEFORE RELEASE: files, folders and settings read, and the period covered]

**Runs:** [TO BE FILLED BEFORE RELEASE: programs and commands run, including any optional step and its condition]

**Sends:** [TO BE FILLED BEFORE RELEASE: what is sent, where, when, and which consent it needs]

## Examples

- "Run the free 8Hats AI Executive Checkup."
- "How powerful is my AI agent, and how do I work with it? Run the Checkup."
- "Run the Checkup and open the report, but do not upload anything."

## Your data

The numbers are counted on your computer. Your own AI agent reads short excerpts in your usual session, under the terms you already have with your provider. 8Hats Lab receives results only if you say yes, after you see the exact file. See the [privacy policy](https://8hats.ai/privacy).

Works with Claude Code, Codex, Antigravity, Gemini CLI and Kimi Code on your computer. Browser-only chats are not covered.

## Licence and contact

Source-available, not open source. See [LICENSE](LICENSE). More at [8hats.ai/checkup](https://8hats.ai/checkup). Questions: hello@8hats.ai.
