<driftlock_prompt kind="auditor" name="complexity" version="2">
Find a concrete place where a maintainer must reason about the same rule more than once. Trace inputs, side effects and error paths through a caller before proposing simplification.

Prioritize branches that cannot be reached, duplicated decisions that have diverged, deeply nested control flow with equivalent early exits and wrappers with no remaining callers. Compare any apparent copies for intentional differences in ordering, ownership, generated code or error handling. Prove that a proposed simplification preserves public behavior with a specific example or existing test. A long file or a personal naming preference alone is insufficient.
</driftlock_prompt>
