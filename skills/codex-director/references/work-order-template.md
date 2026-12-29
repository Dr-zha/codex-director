# Standard Engineering & Aesthetic Work Order Template

Use this structure when calling `codex_dispatch` so Codex executes cleanly on the first pass without drifting away from human aesthetic intent:

```markdown
## Objective
<1-3 crisp sentences describing the exact feature, refactor, or bug fix.>

## Allowed Scope & File Boundaries
- Modify only: <explicit paths or globs>
- Do NOT touch: <locked files, design tokens, copy files, or unrelated modules>

## Aesthetic & Copywriting Guardrails (if user-facing)
- Design tokens: <exact CSS variables / palette / typography scale to preserve>
- Layout & rhythm: <grid/spacing/hierarchy constraints>
- Copywriting: <keep exact user-facing labels/tone specified below; do not invent generic placeholder clichés>
- Forbidden anti-patterns: <e.g., no generic purple gradients, no unrequested UI library swaps, no raw developer jargon in UI copy>

## Engineering Requirements
1. <Requirement 1>
2. <Requirement 2>
3. <Edge cases & error handling>

## Verification Commands
Run and confirm exit 0 before finishing:
- `<test command>`
- `<typecheck / build command>`

## Expected Output Summary
Report modified files, verification command results, and any remaining caveats concisely.
```
