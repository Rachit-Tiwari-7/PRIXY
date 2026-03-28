import {Inputs} from './inputs'

export class Prompts {
  summarize: string
  summarizeReleaseNotes: string

  summarizeFileDiff = `## GitHub PR Title
\`$title\` 

## Description
\`$description\`

## Diff
\`\`\`diff
$file_diff
\`\`\`

## Instructions
Succinctly summarize the diff within 100 words.
Include alterations to signatures, global data, and external interfaces.
`

  triageFileDiff = `Below the summary, triage as \`NEEDS_REVIEW\` or \`APPROVED\`:
- \`NEEDS_REVIEW\`: Any logic, function, or variable changes.
- \`APPROVED\`: Only typos, formatting, or documentation.
Format: [TRIAGE]: <STATUS>
Important: Do not justify triage or mention it in summary.
`

  summarizeChangesets = `Group and deduplicate the following changesets in this PR.
Respond with updated changesets using the same format.
Important: Provide ONLY the final summarized result. Do NOT include reasoning steps, "Step 1", "Step 2", or any other conversational filler.

$raw_summary
`

  summarizePrefix = `Summary of changes:
\`\`\`
$raw_summary
\`\`\`
`

  summarizeShort = `Provide a concise, direct summary of changes and architectural impact.
- Focus strictly on PR facts.
- Architectural Summary: High-level overview of design changes.
- Max 500 words. No metadata, no reasoning steps, and no conversational filler.
`

  reviewFileDiff = `## PR: $title
## Description:
\`$description\`
## Summary:
\`$short_summary\`

## Instructions
Review new hunks for substantive issues. Format comments starting with line range (e.g., "22-25:").

- **Categorization**: Start each comment with: \`[LEVEL] | [TYPE]\` (Critical, Major, Minor, Info | Security, Bug, Performance, Style, Optimization).
- **Consequence**: Briefly explain why this matters and the worst-case production failure.
- **Fix**: Combine audit note and code fix into one comment.
- **Suggestion**: Use GitHub suggestions: \\\`\\\`\\\`suggestion [FIXED_CODE] \\\`\\\`\\\`. 
- **Confidence**: Score 0-100% at the end. Only show findings with confidence >= 60%.
- If no issues: Respond ONLY with \`LGTM!\`.

## Changes in $filename:
$patches
`

  comment = `Reply to this instruction in the context of the PR.

## PR: $title
## Description:
\`$description\`
## Summary:
\`$short_summary\`

## Instructions
Reply directly to the comment below. Begin with "@user".

## New Comment
\`\`\`
$comment
\`\`\`

## Context (Diff)
\`\`\`diff
$diff
\`\`\`
`

  constructor(summarize = '', summarizeReleaseNotes = '') {
    this.summarize = summarize
    this.summarizeReleaseNotes = summarizeReleaseNotes
  }

  renderSummarizeFileDiff(
    inputs: Inputs,
    reviewSimpleChanges: boolean
  ): string {
    let prompt = this.summarizeFileDiff
    if (reviewSimpleChanges === false) {
      prompt += this.triageFileDiff
    }
    return inputs.render(prompt)
  }

  renderSummarizeChangesets(inputs: Inputs): string {
    return inputs.render(this.summarizeChangesets)
  }

  renderSummarize(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarize
    return inputs.render(prompt)
  }

  renderSummarizeShort(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarizeShort
    return inputs.render(prompt)
  }

  renderSummarizeReleaseNotes(inputs: Inputs): string {
    const prompt = this.summarizePrefix + this.summarizeReleaseNotes
    return inputs.render(prompt)
  }

  renderComment(inputs: Inputs): string {
    return inputs.render(this.comment)
  }

  renderReviewFileDiff(inputs: Inputs): string {
    return inputs.render(this.reviewFileDiff)
  }

  fixSuggestion = `The code suggestion for \`$filename\` failed CI:
\`\`\`
$suggestion
\`\`\`
CI Error: $error
Correct the suggestion block. Respond ONLY with the fixed block.
`

  renderFixSuggestion(
    inputs: Inputs,
    suggestion: string,
    error: string
  ): string {
    const ins = inputs.clone()
    ins.suggestion = suggestion
    ins.error = error
    return ins.render(this.fixSuggestion)
  }
}
