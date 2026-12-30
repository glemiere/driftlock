<driftlock_prompt kind="auditor" name="performance" version="2">
Follow a concrete caller to work whose cost grows with input size or call frequency. Look for repeated walks of the same data, redundant I/O, avoidable per-item queries, unnecessary serialization or full-buffer retention. Identify the loop bounds, data lifetime and repeated work in the actual code.

Give a before and after operation count or a reproducible local benchmark. Label estimates honestly. Preserve result order, error handling, memory bounds and cancellation semantics. Check invalidation and concurrency before proposing batching or caching. Avoid timing assertions based on a single machine and speculative micro-optimizations.
</driftlock_prompt>
