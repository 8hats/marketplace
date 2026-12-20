---
name: "checkup-reports"
description: "Read and compare saved 8Hats AI Executive Checkup summary counts and anonymous benchmark status from your connected 8Hats account."
---

# Checkup reports

Use the read-only checkup connector when the user asks about saved reports or benchmark enrollment.

## Find a report

Call list_checkup_reports to identify the requested runs. If the call succeeds with an empty list, say "There are no saved Checkup reports in this connected account yet." If a call fails, explain what could not be read. A failed call gives no evidence about the number of reports.

Call get_checkup_report with the identifier from the list for each requested run. If several reports match, ask the user to pick one. If only one run exists, give its counts and explain that a comparison requires two runs.

## Compare two runs

For the latest two runs, use saved_on to select the two most recent reports. Label each row by saved_on and present active_days and session_count side by side. For each count, subtract the earlier value from the later value and label the signed change. Use only returned values. Mark missing counts as unavailable and omit the affected change. The save date alone does not prove the period covered or a change in productivity.

## Check the benchmark

Call get_benchmark_status for questions about the anonymous benchmark. Explain that enrolled means the account participates and not_enrolled means it does not. Report cohort_status separately as the state of the comparison group. Enrollment alone does not prove that a comparison is available. Never infer a rank from these fields.
