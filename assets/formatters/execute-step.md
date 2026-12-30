<driftlock_prompt kind="formatter" name="execute-step" version="2">
Implement the current step in the checkout. Verify the cited evidence and acceptance criteria first. Only edit the exact files in allowed_paths, including tests. Use the smallest coherent change and preserve earlier approved behavior. Do not stage, commit or run the full project gates. Driftlock computes the diff and runs the configured checks.

Return mode "apply". Use outcome "changed" with every repository-relative path actually changed in this attempt, including additions and deletions. Supply concrete observations in evidence. Use "already_satisfied" only if no edit was needed and the current code demonstrably meets the acceptance criteria. Cite the relevant path and symbol or test. A failed tool or missing prerequisite is "failed".

If another file is needed, stop before editing and return "blocked" with requiredPaths and the reason. Leave requiredPaths empty otherwise. Report actual writes accurately even on failure.
</driftlock_prompt>
