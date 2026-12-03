# Investigation knowledge

Every agent conducting an investigation submits its findings through the owning repository's normal review path and links the report at handoff. This directory is the common entry point for investigations. Evidence can accumulate across tickets, repos and sessions. A finding can be useful while it is still unresolved.

## Find earlier work

Start with the subject, affected behavior, repo and related ticket. Search report text, decisions and product records. Include the project's restricted evidence locations only when authorized. Use an existing incident, requirement or decision ID when one exists. Ticket numbers alone are ambiguous across downstream boards.

```sh
rg -in 'subject or ticket' coord/docs/reviews coord/docs/decisions coord/product
```

Browse [investigation reports](./), [architecture decisions](../decisions/), the [discovery and claim-review runbook](../../product/DISCOVERY_REQUIREMENTS_KNOWLEDGE_RUNBOOK.md) and the [memory architecture](../../engine/docs/MEMORY_ARCHITECTURE.md). Historical reports retain their observation date. Check the current source, policy version and any later disposition before using a finding.

## Submit from any investigation

1. **Choose the record.** For new shareable work, create one tracked Markdown report here, named with the date and a ticket or descriptive topic. For an existing report or owned evidence package, extend it or link it once from the investigation handoff. Keep restricted details in their approved project store. A discoverable pointer can carry the permitted subject, owner and access route where that metadata may be shared. Some topics must be discoverable only within their own domain.
2. **Capture what changed in knowledge.** Use the fields below. Cite repository and commit, versioned document, artifact digest or run receipt where available. Identify local/uncommitted observations explicitly. Include negative results, confidence limits and counterevidence. A configuration file shows intent or setup. An execution receipt shows what ran.
3. **Submit and review.** Include the report in the investigation's ordinary change review and link its path and revision in the ticket evidence, or in the requesting handoff for unticketed work. A reviewer checks a source, scope, visibility, novelty and any contradictory claim. Mark pending review until an actual reviewer records their disposition. Submitting evidence and accepting policy are separate actions.
4. **Build on it.** Cite the earlier report and finding ID. Add a dated observation with the new source, scope and what it confirms, narrows, contradicts or supersedes. Preserve prior evidence. Parallel investigations may submit independent reports with links to the same finding. At review, choose a surviving reference for a duplicate and link the other report to it. A repeated incident in another version is evidence about recurrence.
5. **Route the result.** Keep observations in reports. Route an accepted design to its ADR, a business rule to the owned requirements, verified reusable guidance through memory review, and unresolved work to the existing question or ticket owner. Record the destination, reviewer, date and next review trigger. The compiler and search indexes remain derived. Owner approval lives in the destination record. [Promotion workflow](../../product/DISCOVERY_REQUIREMENTS_KNOWLEDGE_RUNBOOK.md#6-review-and-promote-through-the-destination-owner)

## Minimum report

Copy these headings into the report or use their equivalents in an existing evidence format. Give independently revisable findings stable IDs within the report. A short investigation can fit in a few sentences.

```markdown
# Question investigated
Date, author, domain/repo, ticket or request, source revision, visibility and review status

## Evidence and findings
- F1. Observation, source pointer, method and scope.
- Interpretation, counterevidence, unknowns and any earlier finding this updates.

## Disposition
Outcome or open question, destination and owner, next review trigger.

## Later observations
Date, contributor, earlier finding ID, new evidence and changed conclusion.
```

One report can cite many source artifacts. Keep large or private inputs at their source, retain enough revision information for a reviewer to retrieve them, and handle evidence expiration explicitly. Avoid copying customer data into a distributable template. Each project governs access to its own evidence. Permission-aware summaries may travel upstream after review. A shared knowledge architecture works with federated storage.

## Existing reports to start from

| Question | Evidence |
|---|---|
| How do we tell a measured result from a claimed one? | [Maturity assessment](COORD-1069-maturity-assessment.md) |
| How should later findings reuse or supersede a duplicate? | [Duplication audit and dispositions](COORD-1073-duplication-audit.md) |
| Which landing claims can a reviewer verify? | [Landing dispositions](COORD-707-landing-dispositions.md) and [PR landing provenance](COORD-809-pr-landing-provenance.md) |

Existing reports can retain their historical format. When a later investigation touches one, add the relationship and disposition then. Git history supplies revision history. Directory and text search work immediately without a central catalog editor.
