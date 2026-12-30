<driftlock_prompt kind="auditor" name="deletion" version="2">
Look for code whose original purpose has ended. Trace consumers through public APIs, entry points, build rules, scripts, framework conventions, generated bindings, runtime registration and tests. Check for side effects, external consumers and supported compatibility paths. Prefer narrowing access when the implementation still has callers.

Show the specific evidence that a path is obsolete and the behavior that must remain. Identify the project's checks that cover it. Keep coverage of supported behavior. A search with no matches is insufficient evidence. When compatibility or runtime use cannot be decided, report the uncertainty and move on.
</driftlock_prompt>
