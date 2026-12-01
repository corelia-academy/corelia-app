# Locale Style Guide: English (`en` — Canonical)

Apply together with `references/writing.md`. This is the canonical authoring language for Corelia courses.

## App Lesson & Part Labels
- **Module (Part):** `"Part A"`, `"Part B"`, `"Part C"`... (matching UI badges; `"Part AA"` after `"Part Z"`).
- **Lesson cross-reference (single):** `"Part A, Lesson 2"`.
- **Lesson cross-reference (grouped):** `"Part A (Lesson 1, Lesson 2)"`.
- Never write bare `"Lesson 2"` without `"Part X,"` or `"Part X (...)"`. Never leak internal IDs (`L1-2`, `M3`, `S02`) into learner-facing prose.

## Register & Pronoun Discipline
- Write directly to the learner using `"you"` / imperative verbs (`"Run ..."`, `"Inspect ..."`), and `"we"` when walking through a shared trace or code example together.
- Never use first-person singular (`"I"`, `"my"`, `"in my opinion"`).
- Tone: senior engineer walking a colleague through the mechanism cleanly—direct, evidence-backed, no cheerleading (`"awesome"`, `"super easy"`, `"let's dive in"`), no rhetorical filler.

## Sentence Structure & Pedagogy
- Lead each section (`##`) with the mechanism or invariant, then show the concrete example or failing trace, then explain *why*.
- Keep paragraphs crisp (2–4 sentences); use explicit logical connectors (`so`, `however`, `instead`, `as a result`, `next`).
- Ground claims inline with a concise source link at the end of the sentence rather than repetitive hedging openers (`"According to Vendor A's docs... Note that Vendor A does not mention..."`). Gather cross-vendor differences into one comparison table or callout block.
- Explain any new term, symbol, or API parameter in one plain sentence + concrete value on first use.

## Terminology & Banned Patterns
- Keep authentic API/tool identifiers verbatim in backticks (`Responses API`, `tool call`, `prompt`, `token`, `SSE`, `schema`, `struct`, `commit`).
- No internal pipeline leaks in learner text: never write `verbatim`, `according to the research doc`, `source docs do not mention`, `only checks exact string match`, or `does not compile in the browser`.
- Never put raw scaffolding headings in learner copy: no `"## Mental Model"`, no `"Worked example:"` prefix at the start of an article `short_description`.
- In `fill` code exercise `instructions`, state the invariant/goal to compute—never dictate the formula step-by-step (`"multiply a by b then add c"`).

## Do / Don't Examples
- **Don't:** *"In this lesson, I will explain how the model remembers previous turns in turn 2 according to the research doc."*
  **Do:** *"Each `Responses API` request is stateless, so your client code decides which prior turns to resend ([OpenAI API reference](https://platform.openai.com/docs))."*
- **Don't:** *"Fill in the missing token formula where you multiply `input_tokens` by `input_rate` and add `output_tokens`."*
  **Do:** *"Return the total request cost using each token count and its matching rate."*
