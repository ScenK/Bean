# Unattended sprout steps default to the cheapest model

Each provider's model list in `.bean/clis.json` runs **best-first**. A sprout delegate step that
names no `model` runs on its CLI's **last** (cheapest) model (`unattendedStepSelection`,
`core/src/models.ts`); interactive picks still start at the top. propose_routine tells the brain
to omit `model` unless a step needs coding or long reasoning.

**Why:** a step with no model once fell to the first entry (a premium model needing usage
credits), got a 429, and failed every run. Keep new lists best-first, cheapest last; a
`~/.bean/clis.json` `add` appends, so an added model becomes the unattended default.
