# Safe variant property extraction

## Intent

Prevent a Figma `variantProperties` getter error on a component whose component set already has errors from aborting extraction of the whole page. Keep extracting available node data and report the failed metadata read on the affected component.

## Goals and non-goals

- Read each child property used for `contentHash` safely, so one throwing getter cannot interrupt hashing.
- Read component `variantProperties` independently from component property definitions, and record its error in that node's `limitations`.
- Preserve all other extraction behavior and metadata.
- Do not repair invalid component sets or change the source Figma file.

## Approaches

1. **Safely read properties and report the failed variant read (recommended).** A getter failure skips only that property; the component's extraction records the error. This preserves the most available data and keeps the crawl running.
2. **Remove `variantProperties` from hash summaries.** This avoids the failing getter during hashing, but variant changes would no longer affect the hash.

Proceed with approach 1, as selected by the user.

## Constraints and validation

Keep the change within the plugin extractor. Add a focused regression test with a throwing `variantProperties` getter, verifying extraction completes, other component metadata remains available, and the error appears in `limitations`. Run the targeted plugin test and typecheck.
