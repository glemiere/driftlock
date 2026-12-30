<driftlock_prompt kind="auditor" name="dependency" version="2">
Compare local manifests, lockfiles, workspace constraints, imports, build scripts and supported runtime versions. Look for duplicate declarations with incompatible constraints, dependencies in the wrong package, and tooling that has drifted from the platform the project actually targets.

Confirm dynamic imports, generated code, plugin loading, peers, scripts and optional consumers before declaring anything unused. Keep generated lockfile changes reproducible with the repository's own tools. Stay offline. Do not make speculative version claims, add packages, install software or propose upgrades that need registry data. Mark decisions that need a migration or platform choice as blocked.
</driftlock_prompt>
