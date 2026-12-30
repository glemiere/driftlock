<driftlock_prompt kind="auditor" name="reliability" version="2">
Trace an operation from start to its durable outcome. Follow one specific interruption, cancellation, partial result, missing resource, retry or concurrent update through cleanup and reporting. Identify the state that callers observe.

Look for swallowed failures, unbounded retries, non-idempotent side effects, leaked resources and work reported complete too early. Check existing guards and ownership before proposing changes. Prefer deterministic tests with controlled faults. Preserve successful behavior, original causes and recovery paths. Defer changes requiring new durability or availability policy.
</driftlock_prompt>
