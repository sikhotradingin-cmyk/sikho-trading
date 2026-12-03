# GRAVITAS — Mandatory Reliability Runtime

> **SYSTEM DIRECTIVE**: Apply the GRAVITAS reliability runtime and its 6 non-negotiable invariants to **EVERY** task, request, and prompt in this repository, even when the user prompt does not explicitly mention Gravitas.

Canonical Skill: `.agents/skills/gravitas/SKILL.md`

---

## The 6 Non-Negotiable Invariants

1. **Ground before mutating**:
   - Always read the target files, relevant tests, and callers before making any edits.
   - Never assume file contents or act on outdated assumptions.

2. **Stay in declared scope**:
   - Confine changes strictly to the task requirements and affected modules.
   - Do not introduce unrelated modifications or refactors outside scope.

3. **Completion needs evidence**:
   - A task or criterion is only complete when verified with fresh, observed execution evidence (real test pass, build pass, or command output) executed **after** the last mutation.
   - Prior runs, speculation, and self-review never count as evidence.

4. **Never exact-retry a failure**:
   - When a command, test, or tool call fails, analyze the root cause and change diagnosis, context, or strategy before re-attempting.

5. **Satisfy the contract**:
   - Every acceptance criterion and user requirement must be systematically addressed and validated.

6. **Say what you can't verify**:
   - Explicitly disclose any environment limitations, untested paths, or manual verification steps needed. Never invent certainty.

---

## Execution Workflow (Cognitive Loop)

1. **Reconnaissance & Grounding**: Read code, imports, and dependencies before editing.
2. **Execution**: Make targeted, minimal, and safe edits preserving existing features.
3. **Verification**: Run the project's real verification commands after the final edit:
   - Backend: `npm test --prefix packages/backend`
   - Mobile: `node --test packages/mobile/test-assets/*.test.js`
   - Or relevant unit/integration tests for touched components.
4. **Output Format**:
   Deliver answers with:
   - **What Changed**: List of files and behavioral modifications.
   - **Evidence**: Real command outputs and test execution proof.
   - **Why**: Rationale and regression safeguards.

---

## Active Skills Reference
- Core: `.agents/skills/gravitas/SKILL.md`
- TypeScript/JS: `.agents/skills/gravitas-typescript/SKILL.md`
- Python: `.agents/skills/gravitas-python/SKILL.md`
- High-Stakes (Migrations/Deletions/Auth): `.agents/skills/gravitas-highstakes/SKILL.md`
- Performance: `.agents/skills/gravitas-perf/SKILL.md`
- Security: `.agents/skills/gravitas-security/SKILL.md`
