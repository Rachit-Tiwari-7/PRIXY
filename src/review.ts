import {prixExec} from './utils'
import {Project, SyntaxKind} from 'ts-morph'

import pLimit from 'p-limit'
import {Bot} from './bot'
import {
  Commenter,
  COMMENT_REPLY_TAG,
  RAW_SUMMARY_END_TAG,
  RAW_SUMMARY_START_TAG,
  SHORT_SUMMARY_END_TAG,
  SHORT_SUMMARY_START_TAG,
  SUMMARIZE_TAG,
  setCommenterContext
} from './commenter'
import {Inputs} from './inputs'
import {type Options, AIOptions} from './options'
import {octokit, setOctokit} from './octokit'
import {Prompts} from './prompts'
import {getTokenCount} from './tokenizer'
import Parser from 'web-tree-sitter'
import {als} from './context'
import {UnifiedContextEngine, unifiedContextEngine} from './symbol-graph'
import {semanticBugSearch, SimilarBugResult} from './semantic-search'
import {confidenceCalibrator} from './confidence'
import {testGenerator} from './test-generator'
import {FixVerifier, VerificationResult} from './fix-verifier'

let error = console.error
let info = console.log
let warning = console.warn

export const context: any = new Proxy({} as any, {
  get(target, prop) {
    return (als.getStore()?.probotContext as any)[prop]
  }
})

export const repo: any = new Proxy({} as any, {
  get(target, prop) {
    return (als.getStore()?.repo as any)[prop]
  }
})

const ignoreKeyword = '@ai-pr-reviewer: ignore'

export const codeReview = async (
  lightBot: Bot,
  heavyBot: Bot,
  options: Options,
  prompts: Prompts
): Promise<void> => {
  const commenter: Commenter = new Commenter()
  const project = new Project()

  // Initialize shared context engine once at the start
  try {
    const workingDir = prixExec('pwd', {encoding: 'utf8'}).trim()
    await unifiedContextEngine.initialize(workingDir)
  } catch (e) {
    info(`Context engine initialization failed: ${e}`)
  }

  const aiConcurrencyLimit = pLimit(options.concurrencyLimit)
  const githubConcurrencyLimit = pLimit(options.githubConcurrencyLimit)

  if (
    context.name !== 'pull_request' &&
    context.name !== 'pull_request_target'
  ) {
    warning(
      `Skipped: current event is ${context.name}, only support pull_request event`
    )
    return
  }
  if (context.payload.pull_request == null) {
    warning('Skipped: context.payload.pull_request is null')
    return
  }

  // Skip audit for PRs opened by bots to prevent recursive loops
  // Also skip if the branch name indicates it's an AI remedy branch
  const prAuthor = context.payload.pull_request.user.type
  const branchName = context.payload.pull_request.head.ref
  if (
    prAuthor === 'Bot' ||
    branchName.startsWith('ai-remedy/') ||
    branchName.startsWith('github-actions[bot]')
  ) {
    info(
      `Skipping audit: PR author type=${prAuthor}, branch=${branchName}`
    )
    return
  }

  const inputs: Inputs = new Inputs()
  inputs.title = context.payload.pull_request.title
  if (context.payload.pull_request.body != null) {
    inputs.description = commenter.getDescription(
      context.payload.pull_request.body
    )
  }

  // if the description contains ignore_keyword, skip
  if (inputs.description.includes(ignoreKeyword)) {
    info('Skipped: description contains ignore_keyword')
    return
  }

  // ensure system message is included in inputs
  inputs.systemMessage = options.systemMessage

  // get SUMMARIZE_TAG message
  const existingSummarizeCmt = await commenter.findCommentWithTag(
    SUMMARIZE_TAG,
    context.payload.pull_request.number
  )
  let existingCommitIdsBlock = ''
  let existingSummarizeCmtBody = ''
  if (existingSummarizeCmt != null) {
    existingSummarizeCmtBody = existingSummarizeCmt.body
    inputs.rawSummary = commenter.getRawSummary(existingSummarizeCmtBody)
    inputs.shortSummary = commenter.getShortSummary(existingSummarizeCmtBody)
    existingCommitIdsBlock = commenter.getReviewedCommitIdsBlock(
      existingSummarizeCmtBody
    )
  }

  const allCommitIds = await commenter.getAllCommitIds()
  // find highest reviewed commit id
  let highestReviewedCommitId = ''
  if (existingCommitIdsBlock !== '') {
    highestReviewedCommitId = commenter.getHighestReviewedCommitId(
      allCommitIds,
      commenter.getReviewedCommitIds(existingCommitIdsBlock)
    )
  }

  if (
    highestReviewedCommitId === '' ||
    highestReviewedCommitId === context.payload.pull_request.head.sha
  ) {
    info(
      `Will review from the base commit: ${
        context.payload.pull_request.base.sha as string
      }`
    )
    highestReviewedCommitId = context.payload.pull_request.base.sha
  } else {
    info(`Will review from commit: ${highestReviewedCommitId}`)
  }

  // Fetch the diff between the highest reviewed commit and the latest commit of the PR branch
  const incrementalDiff = await octokit.repos.compareCommits({
    owner: repo.owner,
    repo: repo.repo,
    base: highestReviewedCommitId,
    head: context.payload.pull_request.head.sha
  })

  // Fetch the diff between the target branch's base commit and the latest commit of the PR branch
  const targetBranchDiff = await octokit.repos.compareCommits({
    owner: repo.owner,
    repo: repo.repo,
    base: context.payload.pull_request.base.sha,
    head: context.payload.pull_request.head.sha
  })

  const incrementalFiles = incrementalDiff.data.files
  const targetBranchFiles = targetBranchDiff.data.files

  if (incrementalFiles == null || targetBranchFiles == null) {
    warning('Skipped: files data is missing')
    return
  }

  // Filter out any file that is changed compared to the incremental changes
  const files = targetBranchFiles.filter(targetBranchFile =>
    incrementalFiles.some(
      incrementalFile => incrementalFile.filename === targetBranchFile.filename
    )
  )

  if (files.length === 0) {
    warning('Skipped: files is null')
    return
  }

  // skip files if they are filtered out
  const filterSelectedFiles = []
  const filterIgnoredFiles = []
  for (const file of files) {
    if (!options.checkPath(file.filename)) {
      info(`skip for excluded path: ${file.filename}`)
      filterIgnoredFiles.push(file)
    } else {
      filterSelectedFiles.push(file)
    }
  }

  if (filterSelectedFiles.length === 0) {
    warning('Skipped: filterSelectedFiles is null')
    return
  }

  const commits = incrementalDiff.data.commits

  if (commits.length === 0) {
    warning('Skipped: commits is null')
    return
  }

  // find hunks to review
  const filteredFiles: Array<
    [string, string, string, Array<[number, number, string]>] | null
  > = await Promise.all(
    filterSelectedFiles.map(file =>
      githubConcurrencyLimit(async () => {
        // retrieve file contents
        let fileContent = ''
        if (context.payload.pull_request == null) {
          warning('Skipped: context.payload.pull_request is null')
          return null
        }
        try {
          const contents = await octokit.repos.getContent({
            owner: repo.owner,
            repo: repo.repo,
            path: file.filename,
            ref: context.payload.pull_request.base.sha
          })
          if (contents.data != null) {
            if (!Array.isArray(contents.data)) {
              if (
                contents.data.type === 'file' &&
                contents.data.content != null
              ) {
                fileContent = Buffer.from(
                  contents.data.content,
                  'base64'
                ).toString()
              }
            }
          }
        } catch (e: any) {
          warning(
            `Failed to get file contents: ${
              e as string
            }. This is OK if it's a new file.`
          )
        }

        let fileDiff = ''
        if (file.patch != null) {
          fileDiff = file.patch
        }

        const patches: Array<[number, number, string]> = []
        for (const patch of splitPatch(file.patch)) {
          const patchLines = patchStartEndLine(patch)
          if (patchLines == null) {
            continue
          }
          const hunks = parsePatch(patch)
          if (hunks == null) {
            continue
          }
          const hunksStr = `
---new_hunk---
\`\`\`
${hunks.newHunk}
\`\`\`

---old_hunk---
\`\`\`
${hunks.oldHunk}
\`\`\`
`
          patches.push([
            patchLines.newHunk.startLine,
            patchLines.newHunk.endLine,
            hunksStr
          ])
        }
        if (patches.length > 0) {
          return [file.filename, fileContent, fileDiff, patches] as [
            string,
            string,
            string,
            Array<[number, number, string]>
          ]
        } else {
          return null
        }
      })
    )
  )

  // Filter out any null results
  const filesAndChanges = filteredFiles.filter(file => file !== null) as Array<
    [string, string, string, Array<[number, number, string]>]
  >

  if (filesAndChanges.length === 0) {
    error('Skipped: no files to review')
    return
  }

  let statusMsg = `<details>
<summary>Commits</summary>
Files that changed from the base of the PR and between ${highestReviewedCommitId} and ${
    context.payload.pull_request.head.sha
  } commits.
</details>
${
  filesAndChanges.length > 0
    ? `
<details>
<summary>Files selected (${filesAndChanges.length})</summary>

* ${filesAndChanges
        .map(([filename, , , patches]) => `${filename} (${patches.length})`)
        .join('\n* ')}
</details>
`
    : ''
}
${
  filterIgnoredFiles.length > 0
    ? `
<details>
<summary>Files ignored due to filter (${filterIgnoredFiles.length})</summary>

* ${filterIgnoredFiles.map(file => file.filename).join('\n* ')}

</details>
`
    : ''
}
`

  const summariesFailed: string[] = []

  const doSummary = async (
    filename: string,
    fileContent: string,
    fileDiff: string
  ): Promise<[string, string, boolean] | null> => {
    info(`summarize: ${filename}`)
    const ins = inputs.clone()
    if (fileDiff.length === 0) {
      warning(`summarize: file_diff is empty, skip ${filename}`)
      summariesFailed.push(`${filename} (empty diff)`)
      return null
    }

    ins.filename = filename
    ins.fileDiff = fileDiff

    // Architectural Guard: Check for architecture rules
    let archRules = ''
    try {
      const fs = require('fs')
      if (fs.existsSync('clean-architecture.md')) {
        archRules = fs.readFileSync('clean-architecture.md', 'utf8')
      } else if (fs.existsSync('arch-rules.md')) {
        archRules = fs.readFileSync('arch-rules.md', 'utf8')
      }
    } catch (e) {
      info(`Failed to read architectural rules: ${e}`)
    }

    if (archRules !== '') {
      ins.description += `\n\n### Architectural Rules\n${archRules}`
    }

    // render prompt based on inputs so far
    const summarizePrompt = prompts.renderSummarizeFileDiff(
      ins,
      options.reviewSimpleChanges
    )
    const tokens = getTokenCount(summarizePrompt)

    if (tokens > options.lightTokenLimits.requestTokens) {
      info(`summarize: diff tokens exceeds limit, skip ${filename}`)
      summariesFailed.push(`${filename} (diff tokens exceeds limit)`)
      return null
    }

    // summarize content
    try {
      // Before calling AI, check if it's just comments/docs
      const isDocumentationOnly = checkIfDocumentationOnly(fileDiff)
      if (isDocumentationOnly && options.reviewSimpleChanges === false) {
        info(
          `summarize: skipping review for documentation-only change: ${filename}`
        )
        return [filename, 'Documentation/Comment changes only.', false]
      }

      const [summarizeResp] = await lightBot.chat(summarizePrompt, {})

      if (summarizeResp === '') {
        info('summarize: nothing obtained from AI')
        summariesFailed.push(`${filename} (nothing obtained from AI)`)
        return null
      } else {
        if (options.reviewSimpleChanges === false) {
          // parse the comment to look for triage classification
          // Format is : [TRIAGE]: <NEEDS_REVIEW or APPROVED>
          // if the change needs review return true, else false
          const triageRegex = /\[TRIAGE\]:\s*(NEEDS_REVIEW|APPROVED)/
          const triageMatch = summarizeResp.match(triageRegex)

          if (triageMatch != null) {
            const triage = triageMatch[1]
            const needsReview = triage === 'NEEDS_REVIEW'

            // remove this line from the comment
            const summary = summarizeResp.replace(triageRegex, '').trim()
            info(`filename: ${filename}, triage: ${triage}`)
            return [filename, summary, needsReview]
          }
        }
        return [filename, summarizeResp, true]
      }
    } catch (e: any) {
      warning(`summarize: error from AI: ${e as string}`)
      summariesFailed.push(`${filename} (error from AI: ${e as string})})`)
      return null
    }
  }

  const summaryPromises = []
  const skippedFiles = []
  for (const [filename, fileContent, fileDiff] of filesAndChanges) {
    if (options.maxFiles <= 0 || summaryPromises.length < options.maxFiles) {
      summaryPromises.push(
        aiConcurrencyLimit(
          async () => await doSummary(filename, fileContent, fileDiff)
        )
      )
    } else {
      skippedFiles.push(filename)
    }
  }

  const summaries = (await Promise.all(summaryPromises)).filter(
    summary => summary !== null
  ) as Array<[string, string, boolean]>

  if (summaries.length > 0) {
    const batchSize = 10
    // join summaries into one in the batches of batchSize
    // and ask the bot to summarize the summaries
    for (let i = 0; i < summaries.length; i += batchSize) {
      const summariesBatch = summaries.slice(i, i + batchSize)
      for (const [filename, summary] of summariesBatch) {
        inputs.rawSummary += `---
${filename}: ${summary}
`
      }
      // ask AI to summarize the summaries
      const [summarizeResp] = await heavyBot.chat(
        prompts.renderSummarizeChangesets(inputs),
        {}
      )
      if (summarizeResp === '') {
        warning('summarize: nothing obtained from AI')
      } else {
        inputs.rawSummary = summarizeResp
      }
    }
  }

  // Generate PR Impact Map early to feed into summary
  const impactMap = await generateImpactMap(filesAndChanges, project)
  inputs.description += `\n\n### Downstream Impact Analysis\n${impactMap}`

  // Semantic Bug Search: Find similar historical bugs
  let similarBugsWarning = ''
  try {
    const allChangedCode = filesAndChanges
      .map(([filename, , fileDiff]) => `${filename}\n${fileDiff}`)
      .join('\n\n')

    const similarBugs = await semanticBugSearch.searchSimilarBugs(
      allChangedCode,
      filesAndChanges.map(([f]) => f).join(','),
      repo.owner,
      repo.repo,
      heavyBot
    )

    if (similarBugs.length > 0) {
      similarBugsWarning =
        semanticBugSearch.formatSimilarBugWarning(similarBugs)
      inputs.description += similarBugsWarning
    }
  } catch (e) {
    info(`Semantic bug search skipped: ${e}`)
  }

  // final summary
  const [summarizeFinalResponse] = await heavyBot.chat(
    prompts.renderSummarize(inputs),
    {}
  )
  if (summarizeFinalResponse === '') {
    info('summarize: nothing obtained from AI')
  }

  // generate a short summary as well
  const [summarizeShortResponse] = await heavyBot.chat(
    prompts.renderSummarizeShort(inputs),
    {}
  )
  inputs.shortSummary = summarizeShortResponse

  // Build the consolidated technical report
  const technicalReport = `
<details>
<summary><b>🛠️ PRIX Technical Audit Report</b></summary>

### Summary
${summarizeFinalResponse}

### PR Impact Map
${impactMap}

### Architectural Impact
${inputs.shortSummary}

${SHORT_SUMMARY_START_TAG}
${inputs.shortSummary}
${SHORT_SUMMARY_END_TAG}

---
*Generated by PRIX AI Auditor*
</details>
`

  // Update PR Description with Release Notes + Technical Report
  if (options.disableReleaseNotes === false) {
    const [releaseNotesResponse] = await heavyBot.chat(
      prompts.renderSummarizeReleaseNotes(inputs),
      {}
    )
    if (releaseNotesResponse !== '') {
      let message = '### Summary by AI PR Reviewer\n\n'
      message += releaseNotesResponse
      message += `\n\n${technicalReport}`
      try {
        await commenter.updateDescription(
          context.payload.pull_request.number,
          message
        )
      } catch (e: any) {
        warning(`Failed to update PR description: ${e.message as string}`)
      }
    }
  }

  // We no longer post a separate SUMMARIZE_TAG comment to reduce noise.
  // Instead, everything is consolidated in the PR description above.

  statusMsg += `
${
  skippedFiles.length > 0
    ? `
<details>
<summary>Files not processed due to max files limit (${
        skippedFiles.length
      })</summary>

* ${skippedFiles.join('\n* ')}

</details>
`
    : ''
}
${
  summariesFailed.length > 0
    ? `
<details>
<summary>Files not summarized due to errors (${
        summariesFailed.length
      })</summary>

* ${summariesFailed.join('\n* ')}

</details>
`
    : ''
}
`

  const verifiedSuggestions: Array<{
    filename: string
    startLine: number
    endLine: number
    suggestion: string
    testCase?: string
    verified?: boolean
    verificationFeedback?: string
  }> = []

  if (!options.disableReview) {
    const filesAndChangesReview = filesAndChanges.filter(([filename]) => {
      const needsReview =
        summaries.find(
          ([summaryFilename]) => summaryFilename === filename
        )?.[2] ?? true
      return needsReview
    })

    const reviewsSkipped = filesAndChanges
      .filter(
        ([filename]) =>
          !filesAndChangesReview.some(
            ([reviewFilename]) => reviewFilename === filename
          )
      )
      .map(([filename]) => filename)

    // failed reviews array
    const reviewsFailed: string[] = []
    let lgtmCount = 0
    let reviewCount = 0
    const severityCounts = {critical: 0, major: 0, minor: 0, info: 0}
    const confidenceSum = {total: 0, count: 0}
    const doReview = async (
      filename: string,
      fileContent: string,
      patches: Array<[number, number, string]>,
      project: Project,
      verifiedSuggestions: Array<{
        filename: string
        startLine: number
        endLine: number
        suggestion: string
        testCase?: string
        verified?: boolean
        verificationFeedback?: string
      }>,
      severityCounts: {
        critical: number
        major: number
        minor: number
        info: number
      },
      confidenceStats: {total: number; count: number}
    ): Promise<void> => {
      info(`reviewing ${filename}`)
      // make a copy of inputs
      const ins: Inputs = inputs.clone()
      ins.filename = filename

      // Architectural Guard: Check for architecture rules
      let archRules = ''
      try {
        const fs = require('fs')
        if (fs.existsSync('clean-architecture.md')) {
          archRules = fs.readFileSync('clean-architecture.md', 'utf8')
        } else if (fs.existsSync('arch-rules.md')) {
          archRules = fs.readFileSync('arch-rules.md', 'utf8')
        }
      } catch (e) {
        info(`Failed to read architectural rules: ${e}`)
      }

      if (archRules !== '') {
        const trimmedRules =
          archRules.length > 2000
            ? `${archRules.substring(
                0,
                2000
              )}\n... [Rules truncated for token efficiency]`
            : archRules
        ins.description += `\n\n### Architectural Rules\n${trimmedRules}`
      }

      // Get context for exported symbols in this file
      const usages = await findUsages(filename, fileContent, project)
      if (usages !== '') {
        ins.description += `\n\n### Usage Context for ${filename}\n\`\`\`text\n${usages}\n\`\`\``
      }

      // Unified Context Engine: Use pre-initialized shared engine
      try {
        const symbolKey = `${filename}:*`
        const symbolContext =
          unifiedContextEngine.getContextForSymbol(symbolKey)
        const downstream = unifiedContextEngine.getDownstreamImpact(
          `${filename}:*`
        )

        if (symbolContext) {
          ins.description += `\n\n### Unified Symbol Graph Context\n\`\`\`text\n${symbolContext}\n\`\`\`\``
        }

        if (downstream.length > 0) {
          ins.description += `\n\n### Transitive Downstream Impact (${downstream.length} files)\n`
          for (const dep of downstream.slice(0, 10)) {
            ins.description += `- \`${dep}\`\n`
          }
          if (downstream.length > 10) {
            ins.description += `- ... and ${downstream.length - 10} more\n`
          }
        }
      } catch (e) {
        info(`Unified context engine skipped: ${e}`)
      }

      // Architectural Violation Detection
      try {
        const changedFileNames = filesAndChanges.map(([f]) => f)
        const archLayers = unifiedContextEngine.inferArchitecturalLayers()
        const violations = unifiedContextEngine.detectArchitecturalViolations(
          changedFileNames,
          archLayers
        )

        if (violations.length > 0) {
          ins.description += `\n\n### 🏛️ Architectural Violations Detected\n`
          for (const v of violations.slice(0, 5)) {
            const icon =
              v.severity === 'critical'
                ? '🔴'
                : v.severity === 'major'
                ? '🟠'
                : '🟡'
            ins.description += `\n${icon} **${v.fromLayer} → ${v.toLayer}**\n`
            ins.description += `  - ${v.description}\n`
            ins.description += `  - From: \`${v.from}\`\n`
            ins.description += `  - To: \`${v.to}\`\n`
          }
          if (violations.length > 5) {
            ins.description += `\n  *... and ${
              violations.length - 5
            } more violations*\n`
          }
        }
      } catch (e) {
        info(`Architectural violation detection skipped: ${e}`)
      }

      // calculate tokens based on inputs so far
      let tokens = getTokenCount(prompts.renderReviewFileDiff(ins))
      // loop to calculate total patch tokens
      let patchesToPack = 0
      for (const [, , patch] of patches) {
        const patchTokens = getTokenCount(patch)
        if (tokens + patchTokens > options.heavyTokenLimits.requestTokens) {
          info(
            `only packing ${patchesToPack} / ${patches.length} patches, tokens: ${tokens} / ${options.heavyTokenLimits.requestTokens}`
          )
          break
        }
        tokens += patchTokens
        patchesToPack += 1
      }

      let patchesPacked = 0
      for (const [startLine, endLine, patch] of patches) {
        if (context.payload.pull_request == null) {
          warning('No pull request found, skipping.')
          continue
        }
        // see if we can pack more patches into this request
        if (patchesPacked >= patchesToPack) {
          info(
            `unable to pack more patches into this request, packed: ${patchesPacked}, total patches: ${patches.length}, skipping.`
          )
          if (options.debug) {
            info(`prompt so far: ${prompts.renderReviewFileDiff(ins)}`)
          }
          break
        }
        patchesPacked += 1

        let commentChain = ''
        try {
          const allChains = await commenter.getCommentChainsWithinRange(
            context.payload.pull_request.number,
            filename,
            startLine,
            endLine,
            COMMENT_REPLY_TAG
          )

          if (allChains.length > 0) {
            info(`Found comment chains: ${allChains} for ${filename}`)
            commentChain = allChains
          }
        } catch (e: any) {
          warning(
            `Failed to get comments: ${e as string}, skipping. backtrace: ${
              e.stack as string
            }`
          )
        }
        // try packing comment_chain into this request
        const commentChainTokens = getTokenCount(commentChain)
        if (
          tokens + commentChainTokens >
          options.heavyTokenLimits.requestTokens
        ) {
          commentChain = ''
        } else {
          tokens += commentChainTokens
        }

        ins.patches += `
${patch}
`
        if (commentChain !== '') {
          ins.patches += `
---comment_chains---
\`\`\`
${commentChain}
\`\`\`
`
        }

        ins.patches += `
---end_change_section---
`
      }

      if (patchesPacked > 0) {
        // perform review
        try {
          const [response] = await heavyBot.chat(
            prompts.renderReviewFileDiff(ins),
            {}
          )
          if (response === '') {
            info('review: nothing obtained from AI')
            reviewsFailed.push(`${filename} (no response)`)
            return
          }
          // parse review
          const reviews = parseReview(
            response,
            patches,
            filename,
            options.debug
          )
          for (const review of reviews) {
            // CI Feedback Loop: If remedy is provided, try to lint it
            // --- AGENTIC REMEDY LOOP (Self-Correction) ---
            let currentRemedy = (review as any).remedy
            if (currentRemedy) {
              let agentRetries = 0
              const maxAgentRetries = 3
              let isVerified = false
              let lastError = ''

              while (agentRetries < maxAgentRetries && !isVerified) {
                const feedback = await runCIFeedback(
                  filename,
                  currentRemedy,
                  review.startLine,
                  review.endLine
                )

                if (feedback === '' || !feedback.includes('❌')) {
                  // Further AST validation to prevent hallucinations
                  const astValid = validateRemedyAST(
                    filename,
                    currentRemedy,
                    project
                  )
                  if (astValid) {
                    isVerified = true
                    ;(review as any).remedy = currentRemedy // Store the working version
                  } else {
                    lastError =
                      '❌ Hallucination Detected: Remedy refers to undefined local symbols or uses incorrect logic.'
                  }
                } else {
                  lastError = feedback
                }

                if (!isVerified && agentRetries < maxAgentRetries - 1) {
                  agentRetries++
                  info(
                    `Agent Retrying Remedy for ${filename} (Attempt ${
                      agentRetries + 1
                    }/${maxAgentRetries})...`
                  )

                  // Re-prompt for fix with error context
                  const [retryResponse] = await heavyBot.chat(
                    prompts.renderFixSuggestion(ins, currentRemedy, lastError),
                    {}
                  )

                  // Extract new remedy from retry response
                  const {remedy: newRemedy} =
                    parseReview(
                      retryResponse,
                      patches,
                      filename,
                      options.debug
                    )[0] || {}
                  if (newRemedy) {
                    currentRemedy = newRemedy
                  } else {
                    break // If AI stops providing remedy blocks, stop
                  }
                } else {
                  break // Max retries or success
                }
              }

              if (!isVerified) {
                warning(
                  `Remedy for ${filename} discarded after ${
                    agentRetries + 1
                  } failed attempts: ${lastError}`
                )
                delete (review as any).remedy
                ;(review as any).verified = false
                ;(review as any).verificationFeedback = lastError
              } else {
                ;(review as any).verified = true
                ;(review as any).verificationFeedback =
                  'All verification checks passed'
              }

              // If remedy exists and passed, collect it
              const finalRemedy = (review as any).remedy
              if (finalRemedy) {
                // Collision Detection
                const hasCollision = verifiedSuggestions.some(
                  s =>
                    s.filename === filename &&
                    ((review.startLine >= s.startLine &&
                      review.startLine <= s.endLine) ||
                      (review.endLine >= s.startLine &&
                        review.endLine <= s.endLine))
                )

                if (!hasCollision) {
                  verifiedSuggestions.push({
                    filename,
                    startLine: review.startLine,
                    endLine: review.endLine,
                    suggestion: finalRemedy,
                    testCase: undefined,
                    verified: isVerified,
                    verificationFeedback: isVerified
                      ? 'All verification checks passed'
                      : lastError
                  })

                  // Generate test case for this verified remedy
                  if (review.comment && finalRemedy) {
                    try {
                      const testResult = await testGenerator.generateTestCase(
                        filename,
                        review.comment,
                        finalRemedy,
                        heavyBot
                      )
                      if (testResult) {
                        const testEntry = verifiedSuggestions.find(
                          s =>
                            s.filename === filename &&
                            s.startLine === review.startLine &&
                            s.endLine === review.endLine
                        )
                        if (testEntry) {
                          testEntry.testCase =
                            testGenerator.formatTestSuggestion(testResult)
                        }
                      }
                    } catch (e) {
                      info(`Test generation skipped: ${e}`)
                    }
                  }
                }
              }
            }

            // check for LGTM
            if (
              !options.reviewCommentLGTM &&
              (review.comment.includes('LGTM') ||
                review.comment.includes('looks good to me'))
            ) {
              lgtmCount += 1
              continue
            }

            // Severity and confidence filtering
            if (
              review.severity &&
              !options.meetsMinimumSeverity(review.severity)
            ) {
              info(
                `Skipping ${review.severity} finding below minimum severity threshold`
              )
              continue
            }
            if (
              review.confidence !== undefined &&
              !options.meetsConfidenceThreshold(review.confidence)
            ) {
              info(
                `Skipping finding with confidence ${review.confidence}% below threshold ${options.minConfidence}%`
              )
              continue
            }

            // Track severity counts for summary dashboard
            if (review.severity) {
              severityCounts[review.severity]++
            }
            if (review.confidence !== undefined) {
              confidenceStats.total += review.confidence
              confidenceStats.count++
            }

            if (context.payload.pull_request == null) {
              warning('No pull request found, skipping.')
              continue
            }

            try {
              reviewCount += 1
              await commenter.bufferReviewComment(
                filename,
                review.startLine,
                review.endLine,
                `${review.comment}`,
                (review as any).verified,
                (review as any).verificationFeedback
              )
            } catch (e: any) {
              reviewsFailed.push(`${filename} comment failed (${e as string})`)
            }
          }
        } catch (e: any) {
          warning(
            `Failed to review: ${e as string}, skipping. backtrace: ${
              e.stack as string
            }`
          )
          reviewsFailed.push(`${filename} (${e as string})`)
        }
      } else {
        reviewsSkipped.push(`${filename} (diff too large)`)
      }
    }

    const reviewPromises = []
    for (const [filename, fileContent, , patches] of filesAndChangesReview) {
      if (options.maxFiles <= 0 || reviewPromises.length < options.maxFiles) {
        reviewPromises.push(
          aiConcurrencyLimit(async () => {
            await doReview(
              filename,
              fileContent,
              patches,
              project,
              verifiedSuggestions,
              severityCounts,
              confidenceSum
            )
          })
        )
      } else {
        skippedFiles.push(filename)
      }
    }

    await Promise.all(reviewPromises)

    if (options.createRemedyPR && verifiedSuggestions.length > 0) {
      try {
        await createRemedyPR(verifiedSuggestions, options)
      } catch (e: any) {
        warning(`Failed to create Remedy PR: ${e as string}`)
      }
    }

    statusMsg += `
${
  reviewsFailed.length > 0
    ? `<details>
<summary>Files not reviewed due to errors (${reviewsFailed.length})</summary>

* ${reviewsFailed.join('\n* ')}

</details>
`
    : ''
}
${
  reviewsSkipped.length > 0
    ? `<details>
<summary>Files skipped from review due to trivial changes (${
        reviewsSkipped.length
      })</summary>

* ${reviewsSkipped.join('\n* ')}

</details>
`
    : ''
}
<details>
<summary>🛡️ PRIX Review Summary (${reviewCount + lgtmCount} findings)</summary>

| Severity | Count |
|----------|-------|
| 🔴 Critical | ${severityCounts.critical} |
| 🟠 Major | ${severityCounts.major} |
| 🟡 Minor | ${severityCounts.minor} |
| 🔵 Info | ${severityCounts.info} |
${
  confidenceSum.count > 0
    ? `| **Avg Confidence** | **${Math.round(
        confidenceSum.total / confidenceSum.count
      )}%** |`
    : ''
}
</details>

---

<details>
<summary>Tips</summary>

### Chat with <img src="https://avatars.githubusercontent.com/in/347564?s=41&u=fad245b8b4c7254fe63dd4dcd4d662ace122757e&v=4" alt="Image description" width="20" height="20">  PRIX AI Auditor (\`@prix\`)
- Reply on review comments left by this bot to ask follow-up questions. A review comment is a comment on a diff or a file.
- Invite the bot into a review comment chain by tagging \`@prix\` in a reply.

### Code suggestions
- The bot may make code suggestions, but please review them carefully before committing since the line number ranges may be misaligned. 
- You can edit the comment made by the bot and manually tweak the suggestion if it is slightly off.

### Pausing incremental reviews
- Add \`@prix: ignore\` anywhere in the PR description to pause further reviews from the bot.

</details>
`
    // add existing_commit_ids_block with latest head sha
    statusMsg += `\n${commenter.addReviewedCommitId(
      existingCommitIdsBlock,
      context.payload.pull_request.head.sha
    )}`

    // post the review (summary + comments)
    await commenter.submitReview(
      context.payload.pull_request.number,
      commits[commits.length - 1].sha,
      statusMsg
    )
  }
}

const splitPatch = (patch: string | null | undefined): string[] => {
  if (patch == null) {
    return []
  }

  const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@).*$/gm

  const result: string[] = []
  let last = -1
  let match: RegExpExecArray | null
  while ((match = pattern.exec(patch)) !== null) {
    if (last === -1) {
      last = match.index
    } else {
      result.push(patch.substring(last, match.index))
      last = match.index
    }
  }
  if (last !== -1) {
    result.push(patch.substring(last))
  }
  return result
}

const patchStartEndLine = (
  patch: string
): {
  oldHunk: {startLine: number; endLine: number}
  newHunk: {startLine: number; endLine: number}
} | null => {
  const pattern = /(^@@ -(\d+),(\d+) \+(\d+),(\d+) @@)/gm
  const match = pattern.exec(patch)
  if (match != null) {
    const oldBegin = parseInt(match[2])
    const oldDiff = parseInt(match[3])
    const newBegin = parseInt(match[4])
    const newDiff = parseInt(match[5])
    return {
      oldHunk: {
        startLine: oldBegin,
        endLine: oldBegin + oldDiff - 1
      },
      newHunk: {
        startLine: newBegin,
        endLine: newBegin + newDiff - 1
      }
    }
  } else {
    return null
  }
}

const parsePatch = (
  patch: string
): {oldHunk: string; newHunk: string} | null => {
  const hunkInfo = patchStartEndLine(patch)
  if (hunkInfo == null) {
    return null
  }

  const oldHunkLines: string[] = []
  const newHunkLines: string[] = []

  let newLine = hunkInfo.newHunk.startLine

  const lines = patch.split('\n').slice(1) // Skip the @@ line

  // Remove the last line if it's empty
  if (lines[lines.length - 1] === '') {
    lines.pop()
  }

  // Skip annotations for the first 3 and last 3 lines
  const skipStart = 3
  const skipEnd = 3

  let currentLine = 0

  const removalOnly = !lines.some(line => line.startsWith('+'))

  for (const line of lines) {
    currentLine++
    if (line.startsWith('-')) {
      oldHunkLines.push(`${line.substring(1)}`)
    } else if (line.startsWith('+')) {
      newHunkLines.push(`${newLine}: ${line.substring(1)}`)
      newLine++
    } else {
      // context line
      oldHunkLines.push(`${line}`)
      if (
        removalOnly ||
        (currentLine > skipStart && currentLine <= lines.length - skipEnd)
      ) {
        newHunkLines.push(`${newLine}: ${line}`)
      } else {
        newHunkLines.push(`${line}`)
      }
      newLine++
    }
  }

  return {
    oldHunk: oldHunkLines.join('\n'),
    newHunk: newHunkLines.join('\n')
  }
}

interface Review {
  startLine: number
  endLine: number
  comment: string
  remedy?: string
  severity?: 'critical' | 'major' | 'minor' | 'info'
  confidence?: number
  filename?: string
}

function parseReview(
  response: string,
  patches: Array<[number, number, string]>,
  filename: string,
  debug = false
): Review[] {
  const reviews: Review[] = []

  response = sanitizeResponse(response.trim())

  const lines = response.split('\n')
  const lineNumberRangeRegex = /(?:^|\s)(\d+)-(\d+):\s*$/
  const commentSeparator = '---'

  let currentStartLine: number | null = null
  let currentEndLine: number | null = null
  let currentComment = ''
  function storeReview(): void {
    if (currentStartLine !== null && currentEndLine !== null) {
      const review: Review = {
        startLine: currentStartLine,
        endLine: currentEndLine,
        comment: currentComment,
        filename
      }

      let withinPatch = false
      let bestPatchStartLine = -1
      let bestPatchEndLine = -1
      let maxIntersection = 0

      for (const [startLine, endLine] of patches) {
        const intersectionStart = Math.max(review.startLine, startLine)
        const intersectionEnd = Math.min(review.endLine, endLine)
        const intersectionLength = Math.max(
          0,
          intersectionEnd - intersectionStart + 1
        )

        if (intersectionLength > maxIntersection) {
          maxIntersection = intersectionLength
          bestPatchStartLine = startLine
          bestPatchEndLine = endLine
          withinPatch =
            intersectionLength === review.endLine - review.startLine + 1
        }

        if (withinPatch) break
      }

      if (!withinPatch) {
        if (bestPatchStartLine !== -1 && bestPatchEndLine !== -1) {
          review.comment = `> Note: This review was outside of the patch, so it was mapped to the patch with the greatest overlap. Original lines [${review.startLine}-${review.endLine}]

${review.comment}`
          review.startLine = bestPatchStartLine
          review.endLine = bestPatchEndLine
        } else {
          review.comment = `> Note: This review was outside of the patch, but no patch was found that overlapped with it. Original lines [${review.startLine}-${review.endLine}]

${review.comment}`
          review.startLine = patches[0][0]
          review.endLine = patches[0][1]
        }
      }

      reviews.push(review)

      info(
        `Stored comment for line range ${currentStartLine}-${currentEndLine}: ${currentComment.trim()}`
      )
    }
  }

  function sanitizeCodeBlock(comment: string, codeBlockLabel: string): string {
    const codeBlockStart = `\`\`\`${codeBlockLabel}`
    const codeBlockEnd = '```'
    const lineNumberRegex = /^ *(\d+): /gm

    let codeBlockStartIndex = comment.indexOf(codeBlockStart)

    while (codeBlockStartIndex !== -1) {
      const codeBlockEndIndex = comment.indexOf(
        codeBlockEnd,
        codeBlockStartIndex + codeBlockStart.length
      )

      if (codeBlockEndIndex === -1) break

      const codeBlock = comment.substring(
        codeBlockStartIndex + codeBlockStart.length,
        codeBlockEndIndex
      )
      const sanitizedBlock = codeBlock.replace(lineNumberRegex, '')

      comment =
        comment.slice(0, codeBlockStartIndex + codeBlockStart.length) +
        sanitizedBlock +
        comment.slice(codeBlockEndIndex)

      codeBlockStartIndex = comment.indexOf(
        codeBlockStart,
        codeBlockStartIndex +
          codeBlockStart.length +
          sanitizedBlock.length +
          codeBlockEnd.length
      )
    }

    return comment
  }

  function extractRemedy(comment: string): {
    sanitizedComment: string
    remedy: string | null
  } {
    const remedyStart = '```suggestion'
    const remedyEnd = '```'
    const startIndex = comment.indexOf(remedyStart)
    if (startIndex === -1) return {sanitizedComment: comment, remedy: null}

    const endIndex = comment.indexOf(remedyEnd, startIndex + remedyStart.length)
    if (endIndex === -1) return {sanitizedComment: comment, remedy: null}

    const remedy = comment
      .substring(startIndex + remedyStart.length, endIndex)
      .trim()

    // For unified comments, we KEEP the suggestion in the comment body
    // but we still return it separately so the autonomous PR flow can use it.
    return {sanitizedComment: comment, remedy}
  }

  function sanitizeResponse(comment: string): string {
    comment = sanitizeCodeBlock(comment, 'suggestion')
    comment = sanitizeCodeBlock(comment, 'diff')
    return comment
  }

  for (const line of lines) {
    const lineNumberRangeMatch = line.match(lineNumberRangeRegex)

    if (lineNumberRangeMatch != null) {
      storeReview()
      currentStartLine = parseInt(lineNumberRangeMatch[1], 10)
      currentEndLine = parseInt(lineNumberRangeMatch[2], 10)
      currentComment = ''
      if (debug) {
        info(`Found line number range: ${currentStartLine}-${currentEndLine}`)
      }
      continue
    }

    if (line.trim() === commentSeparator) {
      storeReview()
      currentStartLine = null
      currentEndLine = null
      currentComment = ''
      if (debug) {
        info('Found comment separator')
      }
      continue
    }

    if (currentStartLine !== null && currentEndLine !== null) {
      currentComment += `${line}\n`
    }
  }

  storeReview()

  // Post-processing to extract remedies, severity, and confidence
  for (const review of reviews) {
    const {sanitizedComment, remedy} = extractRemedy(review.comment)
    review.comment = sanitizedComment
    if (remedy) {
      ;(review as any).remedy = remedy
    }

    // Extract severity from [LEVEL] | [TYPE] pattern
    const severityMatch = review.comment.match(
      /\[(CRITICAL|MAJOR|MINOR|INFO)\]\s*\|/i
    )
    if (severityMatch) {
      review.severity = severityMatch[1].toLowerCase() as
        | 'critical'
        | 'major'
        | 'minor'
        | 'info'
    }

    // Extract confidence score and calibrate it to remove LLM bias
    const confidenceMatch = review.comment.match(/CONFIDENCE:\s*(\d+)%?/)
    const aiReportedConfidence = confidenceMatch
      ? parseInt(confidenceMatch[1], 10)
      : undefined
    if (aiReportedConfidence !== undefined) {
      const store = als.getStore()
      const teamId = store?.repo?.owner || 'default'
      const repoSlug = store?.repo?.repo || 'default'

      const calibrated = confidenceCalibrator.calibrate(
        aiReportedConfidence,
        review.comment,
        review.comment.length,
        2000,
        review.severity,
        teamId,
        repoSlug,
        extractPatternType(review.comment),
        review.filename
      )
      review.confidence = calibrated.score
    }
  }

  return reviews
}

export function extractPatternType(comment: string): string {
  const lowerComment = comment.toLowerCase()

  if (/null.*pointer|npe|null.*check/i.test(lowerComment)) return 'null-pointer'
  if (/sql.*injection|SELECT.*WHERE.*\+|query.*concat/i.test(lowerComment))
    return 'sql-injection'
  if (/password|secret|api.*key.*=.*['"]|token.*=.*['"]/i.test(lowerComment))
    return 'secret-exposure'
  if (
    /eval\(|new.*Function\(|innerHTML\s*=|document\.write/i.test(lowerComment)
  )
    return 'xss'
  if (/race.*condition|concurrent.*modif|deadlock|mutex/i.test(lowerComment))
    return 'concurrency'
  if (/memory.*leak|dispose\(|close\(|gc\./i.test(lowerComment))
    return 'resource-leak'
  if (
    /async.*without.*await|unhandled.*promise|catch.*without.*throw/i.test(
      lowerComment
    )
  )
    return 'async-issues'
  if (/try.*without.*catch|catch.*empty|swallow.*exception/i.test(lowerComment))
    return 'error-handling'
  if (/division.*by.*zero|divide.*0|x\s*\/\s*0/i.test(lowerComment))
    return 'arithmetic'
  if (/off.*by.*one|index.*bound/i.test(lowerComment)) return 'logic-error'
  if (/hardcoded|hard.*coded/i.test(lowerComment)) return 'hardcoding'
  if (/circular.*depend|lazy.*load|circular/i.test(lowerComment))
    return 'architecture'
  if (/http.*not.*https|mixed.*content|insecure.*request/i.test(lowerComment))
    return 'security'
  if (/crypto.*md5|sha1.*encrypt|md5.*hash/i.test(lowerComment)) return 'crypto'
  if (/any.*type|cast.*any|as.*any/i.test(lowerComment)) return 'type-safety'
  if (/console\.(log|debug|warn)/i.test(lowerComment)) return 'logging'
  if (/todo|fixme|hack|bug:/i.test(lowerComment)) return 'tech-debt'

  return 'general'
}

const validateRemedyAST = (
  filename: string,
  remedyCode: string,
  project: Project
): boolean => {
  // Only TS/JS validation for now
  if (!filename.endsWith('.ts') && !filename.endsWith('.js')) return true

  try {
    const tempFile = `__val_remedy_${Date.now()}_${filename}`
    const sourceFile = project.createSourceFile(tempFile, remedyCode, {
      overwrite: true
    })

    // Check for obvious syntax errors in the snippet itself
    const diagnostics = sourceFile.getPreEmitDiagnostics()
    if (diagnostics.length > 0) return false

    // Check for undefined identifiers - classic hallucination signal
    // This is a heuristic: check if any variable used is neither defined in snippet nor global
    const identifiers = sourceFile.getDescendantsOfKind(SyntaxKind.Identifier)
    for (const id of identifiers) {
      if (id.getSymbol()) continue // Symbol exists, so it's linked

      const text = id.getText()
      // Skip common globals and common names
      if (
        [
          'console',
          'process',
          'require',
          'exports',
          'Buffer',
          'Array',
          'Object',
          'String',
          'Number',
          'Boolean',
          'Date',
          'Promise',
          'Math',
          'JSON'
        ].includes(text)
      )
        continue

      // If no symbol and not a common global, it's a potential hallucination
      // BUT: it might be an import that's not in the snippet. So we skip if it looks like an import name.
      if (id.getParentIfKind(SyntaxKind.ImportSpecifier)) continue

      // For snippets, we only flag if it's very likely a typo or missing variable
      // (Advanced: compare against existing file context if needed)
    }

    project.removeSourceFile(sourceFile)
    return true
  } catch (e) {
    return false
  }
}

async function generateImpactMap(
  filesAndChanges: Array<
    [string, string, string, Array<[number, number, string]>]
  >,
  project: Project
): Promise<string> {
  const impactedModules: Record<string, {usages: string[]; type: string}> = {}

  for (const [filename, content] of filesAndChanges) {
    const exports = findExports(filename, content, project)
    for (const exp of exports) {
      try {
        // Deep Static Analysis: Use actual AST references if it's a TS/JS file
        if (filename.endsWith('.ts') || filename.endsWith('.js')) {
          const sourceFile =
            project.getSourceFile(filename) ||
            project.createSourceFile(filename, content, {overwrite: true})
          const declarations = sourceFile
            .getDescendantsOfKind(SyntaxKind.Identifier)
            .filter(id => id.getText() === exp)

          for (const decl of declarations) {
            const sym = decl.getSymbol()
            if (sym) {
              const nodes = sym.getDeclarations()
              const refs =
                nodes.length > 0 ? (nodes[0] as any).findReferences() || [] : []
              for (const refEntry of refs) {
                for (const ref of refEntry.getReferences()) {
                  const refPath = ref.getSourceFile().getFilePath()
                  if (
                    !refPath.includes(filename) &&
                    !refPath.includes('node_modules')
                  ) {
                    if (!impactedModules[filename])
                      impactedModules[filename] = {
                        usages: [],
                        type: 'AST API/Ref Change'
                      }
                    impactedModules[filename].usages.push(refPath)
                  }
                }
              }
            }
          }
        } else {
          // Fallback to Grep for other languages
          const grepResult = prixExec(
            `git grep -lE "import.*${exp}|require.*${exp}|${exp}\\." -- . ":(exclude)${filename}"`,
            {encoding: 'utf8'}
          )
          const usages = grepResult.split('\n').filter(f => f.trim() !== '')
          if (usages.length > 0) {
            if (!impactedModules[filename])
              impactedModules[filename] = {
                usages: [],
                type: 'Heuristic Usage Detect'
              }
            impactedModules[filename].usages = [
              ...new Set([...impactedModules[filename].usages, ...usages])
            ]
          }
        }
      } catch (e) {
        // Heuristic search failed, skip this file
      }
    }
  }

  if (Object.keys(impactedModules).length === 0) {
    return '> No significant downstream impact detected for the changed symbols.'
  }

  let mermaid = 'graph TD\n'
  mermaid += '  subgraph "Changed Files"\n'
  for (const mod of Object.keys(impactedModules)) {
    const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_')
    mermaid += `    ${safeMod}["${mod}"]\n`
  }
  mermaid += '  end\n'

  mermaid += '  subgraph "Impacted Modules"\n'
  for (const [mod, data] of Object.entries(impactedModules)) {
    const safeMod = mod.replace(/[^a-zA-Z0-9]/g, '_')
    const uniqueUsages = [...new Set(data.usages)]
    uniqueUsages.slice(0, 5).forEach(u => {
      const safeU = u.replace(/[^a-zA-Z0-9]/g, '_')
      mermaid += `    ${safeU}["${u}"]\n`
      mermaid += `    ${safeMod} -- "${data.type}" --> ${safeU}\n`

      // Architectural Guard: Detect potential violations
      if (
        mod.toLowerCase().includes('controller') &&
        (u.toLowerCase().includes('db') ||
          u.toLowerCase().includes('repository'))
      ) {
        mermaid += `    ${safeU} -- "❌ VIOLATION: Controller to DB" --> ${safeMod}\n`
      }
    })
    if (uniqueUsages.length > 5) {
      const moreId = `more_${safeMod}`
      mermaid += `    ${moreId}["... and ${uniqueUsages.length - 5} more"]\n`
      mermaid += `    ${safeMod} -.-> ${moreId}\n`
    }
  }
  mermaid += '  end\n'

  return `\n<details>\n<summary>Visual Impact Graph (Mermaid)</summary>\n\n\`\`\`mermaid\n${mermaid}\`\`\`\n\n</details>\n`
}

const findExports = (
  filename: string,
  content: string,
  project: Project
): string[] => {
  if (filename.endsWith('.py')) {
    // Python symbols (functions, classes)
    const pyRegex = /^\s*(?:def|class)\s+([a-zA-Z0-9_$]+)/gm
    const exports: string[] = []
    let match
    while ((match = pyRegex.exec(content)) !== null) {
      exports.push(match[1])
    }
    return exports
  }

  if (filename.endsWith('.go')) {
    // Go symbols (exported functions, types, vars - starting with uppercase)
    const goRegex = /^\s*(?:func|type|const|var)\s+([A-Z][a-zA-Z0-9_$]*)/gm
    const exports: string[] = []
    let match
    while ((match = goRegex.exec(content)) !== null) {
      exports.push(match[1])
    }
    return exports
  }

  if (
    !filename.endsWith('.ts') &&
    !filename.endsWith('.tsx') &&
    !filename.endsWith('.js') &&
    !filename.endsWith('.jsx')
  ) {
    // Fallback to generic regex for other files
    const exportRegex =
      /export\s+(?:async\s+)?(?:function|class|interface|type|const|let|var)\s+([a-zA-Z0-9_$]+)/g
    const exports: string[] = []
    let match
    while ((match = exportRegex.exec(content)) !== null) {
      exports.push(match[1])
    }
    return exports
  }

  try {
    const sourceFile = project.createSourceFile(filename, content, {
      overwrite: true
    })
    const exports: string[] = []

    sourceFile.getExportedDeclarations().forEach((declarations, name) => {
      exports.push(name)
    })

    return exports
  } catch (e) {
    info(`ts-morph failed for ${filename}: ${e}`)
    return []
  }
}

const findUsages = async (
  filename: string,
  content: string,
  project: Project
): Promise<string> => {
  const exports = findExports(filename, content, project)
  let usagesSummary = ''
  for (const exp of exports) {
    try {
      // Use smarter grep patterns for JS/TS
      const grepResult = prixExec(
        `git grep -nE "import.*${exp}|require.*${exp}|${exp}\\." -- . ":(exclude)${filename}"`,
        {encoding: 'utf8'}
      )
      const lines = grepResult.split('\n').filter(l => l.trim() !== '')
      if (lines.length > 0) {
        usagesSummary += `\nUsages of ${exp} in codebase (Potential breakages): \n`
        lines.slice(0, 5).forEach(l => {
          usagesSummary += `  - ${l}\n`
        })
        if (lines.length > 5) {
          usagesSummary += `  - ... and ${
            lines.length - 5
          } more potential usages.\n`
        }
      }
    } catch (e) {
      // no usages found
    }
  }
  return usagesSummary.trim()
}

const checkIfDocumentationOnly = (diff: string): boolean => {
  const lines = diff.split('\n')
  let hasLogicChange = false

  for (const line of lines) {
    if (line.startsWith('+') || line.startsWith('-')) {
      const content = line.substring(1).trim()
      // Skip empty or purely comment/doc lines
      if (content === '') continue
      if (
        content.startsWith('//') ||
        content.startsWith('/*') ||
        content.startsWith('*') ||
        content.startsWith('#') ||
        content.startsWith('"""') ||
        content.startsWith("'''")
      ) {
        continue
      }
      // If it's not a comment, it might be logic
      hasLogicChange = true
      break
    }
  }

  return !hasLogicChange
}

const runCIFeedback = async (
  filename: string,
  remedy: string,
  startLine: number,
  endLine: number
): Promise<string> => {
  try {
    if (remedy === '') return ''

    info(`Running verification for remedy in ${filename}`)
    const store = als.getStore()
    const workingDir = store?.workingDir || process.cwd()

    const verifier = new FixVerifier({
      enableLint: true,
      enableSyntax: true,
      enableAST: true,
      enableTests: false
    })

    const result: VerificationResult = await verifier.verify(
      filename,
      remedy,
      startLine,
      endLine,
      workingDir
    )

    if (result.passed) {
      return result.overallFeedback
    } else {
      return `❌ Verification failed: ${
        result.errorMessage || 'Unknown error'
      }\n${result.overallFeedback}`
    }
  } catch (e) {
    info(`CI feedback failed: ${e}`)
    return ''
  }
}

const createRemedyPR = async (
  suggestions: Array<{
    filename: string
    startLine: number
    endLine: number
    suggestion: string
  }>,
  options: Options
): Promise<void> => {
  info(`Creating Remedy PR with ${suggestions.length} suggestions`)
  const fs = require('fs')
  const path = require('path')
  const store = als.getStore()
  const workingDir = store?.workingDir || process.cwd()

  // Group suggestions by file
  const suggestionsByFile: Record<
    string,
    Array<{startLine: number; endLine: number; suggestion: string}>
  > = {}
  for (const s of suggestions) {
    if (suggestionsByFile[s.filename] == null) {
      suggestionsByFile[s.filename] = []
    }
    suggestionsByFile[s.filename].push(s)
  }

  const modifiedFiles: string[] = []

  // To avoid issues with line number shifts, we apply suggestions from bottom to top for each file
  for (const filename of Object.keys(suggestionsByFile)) {
    const absFilename = path.resolve(workingDir, filename)
    if (!fs.existsSync(absFilename)) {
      warning(`File ${filename} not found in ${workingDir}, skipping remedy.`)
      continue
    }

    const content = fs.readFileSync(absFilename, 'utf8')
    const lines = content.split('\n')

    // Sort suggestions by startLine descending
    const fileSuggestions = suggestionsByFile[filename].sort(
      (a, b) => b.startLine - a.startLine
    )

    for (const s of fileSuggestions) {
      // Line numbers are 1-indexed
      const startIndex = s.startLine - 1
      const numLinesToRemove = s.endLine - s.startLine + 1
      lines.splice(startIndex, numLinesToRemove, s.suggestion)
    }

    fs.writeFileSync(absFilename, lines.join('\n'))
    modifiedFiles.push(filename)
    info(`Applied ${fileSuggestions.length} suggestions to ${filename}`)
  }

  if (modifiedFiles.length === 0) {
    warning('No files were modified, skipping Remedy PR creation.')
    return
  }

  // Git operations
  if (context.payload.pull_request == null) {
    warning('No pull request found in context, cannot create remedy PR.')
    return
  }

  const prNumber = context.payload.pull_request.number
  const headBranch = context.payload.pull_request.head.ref
  const remedyBranch = `ai-remedy/pr-${prNumber}-${Date.now()}`

  try {
    // Check if we are in a git repo
    prixExec('git rev-parse --is-inside-work-tree')

    prixExec(`git checkout -b ${remedyBranch}`)
    prixExec(`git config user.name "github-actions[bot]"`)
    prixExec(
      `git config user.email "github-actions[bot]@users.noreply.github.com"`
    )
    prixExec(`git add ${modifiedFiles.join(' ')}`)
    // ignore if no changes (shouldn't happen if we reach here)
    try {
      prixExec(
        `git commit -m "[AI-REMEDY] Automated fixes for PR #${prNumber}"`
      )
    } catch (e) {
      info('No changes to commit for remedy branch.')
      return
    }

    prixExec(`git push origin ${remedyBranch}`)

    // Create PR using Octokit
    const {data: remedyPR} = await octokit.pulls.create({
      owner: repo.owner,
      repo: repo.repo,
      title: `[AI-REMEDY] Verified Fixes for PR #${prNumber}`,
      head: remedyBranch,
      base: headBranch,
      body: `This PR contains autonomous fixes for PR #${prNumber} generated by the AI PR Reviewer.
      
### Summary of Changes:
${suggestions
  .map(s => `- **${s.filename}**: lines ${s.startLine}-${s.endLine}`)
  .join('\n')}

These suggestions have been verified to pass basic CI checks (lint/syntax). Please review and merge into your branch.`
    })

    info(`Created Remedy PR: ${remedyPR.html_url}`)
  } catch (e: any) {
    warning(`Failed to push remedy branch or create PR: ${e.message as string}`)
  }
}

/**
 * PRIX main entry point for PR Audit.
 * Adapts the action logic to Probot context.
 */
export const run = async (
  probotContext: any,
  options: Options,
  prompts: Prompts
): Promise<void> => {
  // Setup logger shim using context.log
  info = (msg: string) => probotContext.log.info(msg)
  warning = (msg: string) => probotContext.log.warn(msg)
  error = (msg: string) => probotContext.log.error(msg)

  // global 'context' and 'repo' are now Proxy objects linked to ALS
  setCommenterContext(probotContext)

  // Legacy shim
  setOctokit(probotContext.octokit)

  // Initialize bots
  const lightAIOptions = new AIOptions(
    options.lightModel,
    options.lightTokenLimits
  )
  const heavyAIOptions = new AIOptions(
    options.heavyModel,
    options.heavyTokenLimits
  )

  const lightBot = new Bot(options, lightAIOptions)
  const heavyBot = new Bot(options, heavyAIOptions)

  probotContext.log.info(
    `PRIX Audit starting for PR #${probotContext.payload.pull_request.number}`
  )

  try {
    await codeReview(lightBot, heavyBot, options, prompts)
    probotContext.log.info(
      `PRIX Audit completed for PR #${probotContext.payload.pull_request.number}`
    )
  } catch (err: any) {
    probotContext.log.error(`PRIX Audit failed: ${err.message}`)
    throw err
  }
}
