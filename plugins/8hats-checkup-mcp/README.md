# 8Hats Checkup (Cloud Connector)

Read saved 8Hats AI Executive Checkup summaries in Claude, compare two runs, or check your anonymous benchmark enrollment. The connector uses OAuth 2.1 to access https://app.8hats.ai/mcp. It reads existing reports and cannot run a new Checkup.

## Install

```text
/plugin install 8hats-checkup-mcp --marketplace 8hats/marketplace
```

When Claude asks you to connect, sign in to the 8Hats account where you saved your reports.

## Read-only tools

- `list_checkup_reports` lists saved runs and their dates.
- `get_checkup_report` reads active days and session counts for one run.
- `get_benchmark_status` reads enrollment and cohort status.

## Example prompts

- "Which Checkup reports are saved in my account?"
- "Compare active days and session counts for my last two runs."
- "Am I enrolled in the anonymous benchmark? Is my cohort ready?"

## Privacy & Support

The connector reads only aggregate summary counts and benchmark status, never prompts, source code, or transcripts.

[Privacy Policy](https://8hats.ai/privacy) · [8Hats AI Executive Checkup](https://8hats.ai/checkup) · [hello@8hats.ai](mailto:hello@8hats.ai)
