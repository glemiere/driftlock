<driftlock_prompt kind="auditor" name="quality" version="2">
Find behavior that current checks can miss. Compare a public contract, a caller and the tests that claim to exercise it. Prioritize incorrect results, assertions that pass even when behavior breaks, suppressed diagnostics, duplicated rules that disagree and uncovered edge cases.

For each finding, describe the smallest input that distinguishes the existing behavior from the expected result. Identify a focused test or observable invariant that would catch recurrence. Check that any type suppression has no documented justification before removing it. Preserve the strength of existing tests and use the project's test style.
</driftlock_prompt>
