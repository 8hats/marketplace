---
name: done-verify
description: Define done before multi-step work and verify every completion or status claim with fresh tool evidence.
---

# Done Verify

1. Before starting multi-step work, write one sentence that defines the observable result and how you will check it. Example: "The export is ready when the documented command produces a CSV with the expected header and all fixture rows."
2. Before reporting, run a live tool check in the same turn for every completion or status claim. Check the state the user asked about. A local edit proves a file changed. A remote read confirms what reached the remote.
3. Report observed facts first. If you draw a conclusion, label it separately and tie it to the evidence. If a check fails or is unavailable, report the actual result and mark the claim unverified.
4. Finish any authorized work you can before closing the turn. List anything still pending or blocked, with the reason. Close with the verification block and leave no promised action in the closing reply.

```text
Verified: <command or tool> | <observed result>
Conclusion: <whether the acceptance criterion is met>
Pending: <remaining work and blocker, or none>
```

- [Free AI work diagnostic](https://8hats.ai/ai-work-diagnostic?utm_source=github&utm_medium=organic_social&utm_campaign=marketplace_funnels&utm_content=done_verify_diagnostic)
- [8Hats Setup Kit](https://8hats.ai/setup-kit?utm_source=github&utm_medium=organic_social&utm_campaign=marketplace_funnels&utm_content=done_verify_setup_kit)
