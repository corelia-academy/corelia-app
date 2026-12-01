# Writing & Formatting Standards (`course-author`)

Cross-cutting authoring standards that supplement `principles.md` (which mirrors `/learn/learning-principles` and is read-only here). When this file specifies concrete rules beyond `principles.md`, follow this file together with the target locale guide in `references/locales/<locale>.md`.

- **New courses default to canonical `en`** (`brief.language = "en"`), then localize across the other 6 supported locales (`vi`, `ja`, `ko`, `zh-CN`, `zh-TW`, `es`) using `references/locales/<locale>.md`.
- **Legacy courses without `brief.language`** default to `vi` (`references/locales/vi.md`).

## Naming Parts & Lessons in Learner-Facing Prose

Text seen by learners must refer to sections and lessons using the exact labels rendered by the app — never internal IDs (`L1-2`, `M3`, `S02`).

- **Part (module):** `"Part A"`, `"Part B"`, `"Part C"`... (continuing `"Part AA"`, `"Part AB"`... after Z) matching module order in the curriculum.
- **Lesson cross-reference:** always qualify with the enclosing Part using the format defined in `references/locales/<locale>.md` (e.g., `"Part A, Lesson 2"` / `"Part A (Lesson 1, Lesson 2)"` for `en`; `"Part A, Bài 2"` / `"Part A (Bài 1, Bài 2)"` for `vi`). Never use bare cross-course numbering or unqualified `"Lesson 2"` / `"Bài 2"`.
- Cite external sources by source name or URL; never expose internal `source_ids`.
- Compute labels from `curriculum.json`; whenever curriculum order changes, regenerate `labels.json` and update cross-references.

## Diagrams

Anything with shape or structure should be visible, not prose-only. Use diagrams when a paragraph describes multiple actors and relationships, a multi-step flow, a trust/state contrast, or a screen/layout learners will recognize. Draw unverified or invalidated links as crossed dashed edges.

**Do not overuse.** Every diagram must clarify structure, flow, or contrast that prose alone communicates poorly. Never add decorative diagrams, 1-sentence restatements, or diagrams exceeding platform limits. At most one diagram per `##` section and usually 1–3 per lesson; merge two diagrams if one expresses both cleanly.

**Text and diagram stand independently and reinforce each other:**
1. *Diagram alone:* node and edge labels carry the core takeaway (who calls whom, what comes first, which path is untrusted). `alt` states that takeaway clearly.
2. *Text alone:* surrounding prose is self-contained without needing `"see diagram above"` as a crutch.
3. *Shared vocabulary:* prose directs attention using the exact node label and adds what the box cannot show (rationale, concrete values, edge cases). Text and diagram always use the exact same term for the same concept.

## Core Engineer Voice (All Locales)

- **Grounded & direct:** write like a seasoned engineer explaining how something actually works to a capable peer — clear, direct, zero hype, zero cheerleading (`"awesome"`, `"super easy"`), zero fabricated numbers. Cite verified facts inline with a concise source link instead of repeating defensive disclaimers (`"According to Vendor X's docs..."`) in every paragraph. When providers or versions truly differ, group differences into one compact table or callout block.
- **General titles vs concrete opening scenarios:** open with a concrete, observable scenario with real values, but keep the lesson `title` general to the rule or mechanism (no narrow example counters baked into the title).
- **Zero internal process leaks:** never expose research/verification/grader mechanics in learner text (`verbatim`, `"as stated in the research doc"`, `"source does not mention"`, `"only checks exact string match"`, `"does not compile in the browser"`, raw scaffolding headings like `## Mental Model` / `## Mô hình tư duy`, or `"Worked example:"` / `"Lời giải mẫu"` at the start of an article `short_description`).
- **Complete sentences & clear transitions:** write full grammatical sentences with explicit logical connectors; open each section with the main takeaway or objective before diving into steps, and explain the *why* before the *how*.
- **Natural signposting & first-mention explanations:** short transition cues between steps are encouraged; define any concept, API term, or symbol in simple words plus a tiny example on first use in the course.
- **Locale-specific rules (pronouns, kept English terms, banned calques, lesson label syntax):** follow `references/locales/<locale>.md` strictly.
