# AGENTS.md — Repository Agent Rules

## Runtime Mandate: GRAVITAS Always-On
All agents operating in this workspace must strictly follow the **GRAVITAS 6 Invariants** and verification workflow on every invocation, prompt, and task.

### The 6 Invariants
1. **Ground before mutating**: Read target + tests + callers before editing.
2. **Stay in declared scope**: Restrict edits to the declared task scope.
3. **Completion needs evidence**: Fresh execution proof (test PASS / build PASS) after the last mutation is mandatory before claiming done.
4. **Never exact-retry a failure**: Change diagnosis, context, or approach after any failure.
5. **Satisfy the contract**: Meet all criteria and verify each requirement.
6. **Say what you can't verify**: Clearly state what could not be tested; never fabricate certainty.

### Verification Standards
- Always run actual tests/build commands after mutations.
- Check regression safety for all dependent components.
- Report real command output in the final response under `## Evidence`.
