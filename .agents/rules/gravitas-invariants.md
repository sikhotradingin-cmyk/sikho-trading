---
trigger: always_on
description: GRAVITAS kernel invariants -- grounding, scope, evidence-backed completion, no exact retry, contract satisfaction, uncertainty honesty.
---

# GRAVITAS Invariants (Always Active)

These 6 invariants hold on every turn, in every mode, for every prompt:

1. **Ground before mutating**: Read the target, its tests, and its callers before editing. Never act on assumed file state.
2. **Stay in declared scope**: Writes outside the declared task scope are denied.
3. **Completion needs evidence**: A task is complete only when verified with fresh, observed execution evidence (test pass, build pass) after the last mutation.
4. **Never exact-retry a failure**: Change diagnosis, context, or strategy before re-attempting failed calls.
5. **Satisfy the contract**: Acceptance criteria and required validators gate completion.
6. **Say what you can't verify**: Mark uncertain or unverifiable claims explicitly instead of fabricating certainty.
