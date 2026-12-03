# Channel project scope fails closed

`chatops/channel-projects.ts` (#1252, epic #1251) decides which registered projects, skills and
sprouts a chatops channel may reach. Grants live in `bean.db` `chatops_channel_projects`
(per surface + admin scope, never a thread), stored as canonical paths (realpath, else resolve;
no trailing slash). Rules — don't loosen them:

- No grant, or a grant whose path left `projects.json`, = no project (`resolveChannelProjects` → `[]`).
  Stored grants are compared as stored, never re-resolved: a symlink left at a moved project's old
  path must not hand its grant to the link's target.
- Global vs project-specific skill is decided against the **full** registry before filtering: a
  skill linked only to an ungranted project is hidden, never "global". A project-specific skill
  runs only in an allowed project that lists it (`isSkillAllowedForProject`).
- Sprout ownership comes from execution, not the display-only `Routine.projects`:
  `effectiveSproutProjects` = listed projects ∪ the innermost registered project of every
  delegate/command step folder; `undefined` for a Scratch step, an unregistered/ancestor folder or
  a command watch. `isSproutAllowed` also refuses a sprout touching no project. A parent-project
  grant does not cover a step inside a nested registered project.
