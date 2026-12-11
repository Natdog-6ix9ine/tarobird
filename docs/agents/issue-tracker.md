# Issue tracker: Local Markdown

- Use `.scratch/<feature>/spec.md` for the spec.
- Keep one file per ticket at `.scratch/<feature>/issues/<NN>-<slug>.md`,
  numbered from `01`.
- Record triage in a `Status:` line. Append discussion under `## Comments`.
- When a skill says to publish a spec or ticket, write it to the local path.
  Read existing tickets by path or by number within the current feature.
- For `/wayfinder`, keep the map at `.scratch/<effort>/map.md`. Record
  dependencies as `Blocked by: NN, NN` and work on the first open,
  unclaimed ticket whose blockers are resolved.
