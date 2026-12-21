# 8Hats Checkup for Gemini CLI

The separate 8Hats AI Executive Checkup runs a local diagnostic on how you work with AI agents. It reads history only in folders you confirm and opens a report on your computer. Saving a summary to your account is optional. Never upload raw prompts or source code without explicit user approval.

For saved reports, sign in to 8Hats when prompted. This extension has read access only through https://app.8hats.ai/mcp and cannot run the diagnostic.

When asked to compare runs, use `list_checkup_reports` to find them by save date and `get_checkup_report` to read each summary. Show active days and session counts by date. If a request fails, explain the error. Only a successful empty list means there are no saved reports. Use `get_benchmark_status` for enrollment and group readiness.
