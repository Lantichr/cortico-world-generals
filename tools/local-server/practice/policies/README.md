Owner: `s1-old/manifest.json`, `s1-new/manifest.json`, `../profiles.mjs`, `../rules.mjs` and `../rule-policy.mjs`.

# Frozen S1 policies

`hard` (alias `s1-old`) loads the policy closure from commit `22c9f9bd7280f00c618eb0ca31acb6d167c70449`,
the minimal FFA-admission adaptation of `6feaa73`. The policy algorithm is unchanged.
`medium` (alias `s1-new`) loads the policy closure from `45d5572bc2f7cf02a134be92f88d13d945c03dcd`.
It includes the shared-defense and FFA changes at that revision; it excludes later experiments.

Each manifest lists the entry and SHA256 of every copied TypeScript dependency. The adapter
checks them before importing. Files retain their Git source bytes and are covered by `LICENSE`.
Changes to these snapshots require a new named profile and provenance; do not silently edit a policy.

`city-half-1` loads the current packaged backend from `src/agent/city-half.ts` at the repository
root. Its Python policy and Harris license remain under `src/agent/city-half/`.


Team games keep these snapshots intact. `../profiles.mjs` passes their team-only internal planning view through `src/agent/team-policy.ts`: allies are excluded from combat operands and their visible holdings are route exclusions. No-alliance frames use the original observation without an added intent.

Special games load an explicitly labeled `+local-rules/1` derivative. `../rule-policy.mjs` compiles the verified dependency closure in memory with isolated module instances, replacing only the bodies of `analysis.production` and `analysis.knownWall`. Their internal callers use the same replacements. No snapshot file or ordinary ESM import is modified. `../profiles.mjs` adds terrain flags, updates confirmed historical general landmarks and resets tasks after own-general relocation. Standard and City-State games retain the direct snapshot import. Defection reads observed reinforcements each frame and does not search future casualty-credit chains.
