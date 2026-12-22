# Which engineering tools are worth a short trial?

Work from this packet only. Treat the candidate descriptions and workspace notes as citations. No repository search, external lookups, installation, or project edits. Write only the workflow deliverables.

Recommend up to three candidate-and-workflow pairs worth trying this week. For each, cite both sources, identify a concrete gap, propose a measurable trial, and state what result would make you drop it. Include one tempting mismatch. When synthesizing, use all three submissions, attribute support, preserve useful dissent, and remove unsupported claims.

## Candidate tools

| Candidate | Summary |
|---|---|
| `context-budget-audit` | Audit prompt cache boundaries, tool descriptions, and duplicated context across multi-agent handoffs. |
| `e2e-verification-kit` | Map user-facing workflows to repeatable isolated checks with observable pass/fail evidence. |
| `deterministic-data-layer` | Move retrieval, filtering, and schema validation into deterministic tested scripts instead of ad-hoc prompts. |
| `decision-eval-rubric` | Evaluate multi-step agent decisions and progress toward a goal, not just the final output. |
| `visual-diff-gallery` | Render side-by-side layout snapshots across terminal widths to catch clipping and overlap regressions. |

## Workspace notes

| Area | Open question |
|---|---|
| `test/e2e/m2b.test.ts` | Scripted tests cover borrowed panes, review loops, and gated recovery. Can three existing tabs run as a panel and preserve a dissenting view? |
| `src/engine/contextPack.ts` and `src/cli/new.ts` | Context Packs include prior handoffs while some template prompts also interpolate `{{arrivals}}`. How do we remove duplication without dropping full-output links? |
| `src/canvas/layout.ts` and `src/canvas/autoLayout.ts` | Automatic layout widens graphs on narrow panes. Which metric best catches width regressions across all templates? |
