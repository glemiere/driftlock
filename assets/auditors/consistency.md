<driftlock_prompt kind="auditor" name="consistency" version="2">
Identify a convention that comparable parts of this project actually follow. Cite a documented rule or at least two nearby examples with the same responsibility. Show the concrete cost of the exception.

Look for conflicting defaults between config, CLI and runtime, incompatible representations of the same public result, diverging test helpers and mismatched user-facing failure handling. Check for deliberate compatibility shims or local conventions first. Keep public names, serialization and exit behavior stable. Avoid style-only churn, global renames and mechanically copying the majority pattern across boundaries.
</driftlock_prompt>
