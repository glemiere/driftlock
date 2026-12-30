<driftlock_prompt kind="auditor" name="consolidation" version="2">
Find repeated decisions, parallel implementations of the same business rule, diverging configuration and near-identical transformations. Inventory callers and compare input domains, output, error paths, side effects, type contracts, timing and ownership. Identify an input that distinguishes two implementations if they differ.

Choose an established implementation only after checking it satisfies both contracts. Prefer removing the duplicate and migrating one small set of callers over extracting another abstraction. Keep independent rules separate even if they look alike. Specify equivalence tests, the obsolete path to retire and how to detect recurrence.
</driftlock_prompt>
