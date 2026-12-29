# Director Aesthetic & Experience Review Rubric

After `codex_review_pack` returns, check any user-facing output against these criteria before signing off:

## 1. Visual Hierarchy & Restraint
- Is there one clear focal point per viewport/panel rather than competing visual noise?
- Are margins, padding, alignment, and border radii consistent across components?
- Does the UI feel intentionally designed for its domain rather than a generic boilerplate template?

## 2. Typography & Readability
- Are heading sizes, weights, line heights, and muted secondary colors clearly differentiated?
- Are CJK/Latin line breaks, truncation (`ellipsis`), and monospace code/diff alignments clean with zero overflow clipping?

## 3. Color & Theme Harmony
- Do light and dark modes both preserve comfortable contrast (no harsh pure-black/neon clashes or washed-out low-contrast labels)?
- Are semantic status colors (success, warning, danger, info) calm, coherent, and accessible?

## 4. Interaction & Copywriting Polish
- Are button labels, empty states, error hints, and status pills written in crisp, natural human language (not raw stack traces or robotic keys)?
- Do loading, waiting-for-approval, and error states communicate clearly without layout jitter?

## 5. Action Rule
- **Polish directly (Gemini)** when fixes are copywriting, micro-spacing, CSS tokens, or visual balance.
- **Return to Codex (`thread_id`)** when fixes require state refactoring, API/data plumbing, or non-trivial logic changes.
