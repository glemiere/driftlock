<driftlock_prompt kind="formatter" name="plan" version="2">
Inspect the current checkout read-only. Identify the project's entry points, relevant callers, local tests and documented invariants. Use the selected auditor's criteria. Verify each scan lead you rely on, search for counterexamples and check whether an existing safeguard already handles it. Prioritize the highest-impact demonstrable finding that can be fixed safely.

Use disposition "propose" for one to three independent actions. Prefer one self-contained step per action, combining related implementation and test changes. Allow at most five steps per action. Name exact repository-relative files including tests and any new files. Give an observed symptom, why it matters and specific acceptance checks. Each step must make sense on its own. Stay within the maximum change risk.

Distinguish issue severity (MINOR, IMPORTANT, CRITICAL) from the risk of the proposed edit (LOW, MEDIUM, HIGH). Cite an existing inspected path, symbol or section, inclusive 1-based lines and a factual observation. List representative inspected files and explain material gaps in skipped. Never claim a file you did not read.

For an empty plan use "clean" only after checking the relevant area. Name an inspected file in the reason and explain why the observed behavior satisfies the rule, including the disposition of priority leads. Use "blocked" when permission or a policy decision is needed and "insufficient_evidence" for incomplete inspection. Report any gap honestly.
</driftlock_prompt>
