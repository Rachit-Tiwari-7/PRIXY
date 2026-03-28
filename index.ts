import {Probot} from 'probot'
import {Options} from './src/options'
import {Prompts} from './src/prompts'
import {run as runAudit} from './src/review'
import {run as runChat} from './src/review-comment'
import {als} from './src/context'
import {setOctokit} from './src/octokit'
import {checkoutRepo} from './src/checkout'
import {rmSync} from 'fs'
import {join} from 'path'
import {feedbackCapture} from './src/feedback-capture'
import {feedbackTracker} from './src/feedback-tracker'

/**
 * PRIX (AI PR Reviewer and Auditor)
 * Probot Service Entry Point
 */
export default (app: Probot, {getRouter}: any) => {
  app.log.info('PRIX module loading...')

  // 0. Health Check for Hugging Face
  if (getRouter) {
    const router = getRouter()
    router.get('/', (_req: any, res: any) => {
      res.status(200).send('PRIX Service is Running')
    })
    router.get('/ping', (_req: any, res: any) => {
      res.status(200).send('pong')
    })
  }

  app.log.info('PRIX Service Started')

  function parseSeverityLevel(
    value?: string
  ): 'critical' | 'major' | 'minor' | 'info' {
    const validLevels: Array<'critical' | 'major' | 'minor' | 'info'> = [
      'critical',
      'major',
      'minor',
      'info'
    ]
    if (value && validLevels.includes(value as any)) {
      return value as 'critical' | 'major' | 'minor' | 'info'
    }
    return 'minor'
  }

  // Helper to initialize options from environment variables
  const getOptions = () => {
    return new Options(
      process.env.DEBUG === 'true',
      process.env.DISABLE_REVIEW === 'true',
      process.env.DISABLE_RELEASE_NOTES === 'true',
      process.env.MAX_FILES || '0',
      process.env.REVIEW_SIMPLE_CHANGES === 'true',
      process.env.REVIEW_COMMENT_LGTM === 'true',
      process.env.PATH_FILTERS ? process.env.PATH_FILTERS.split(',') : null,
      process.env.SYSTEM_MESSAGE || '',
      process.env.LIGHT_MODEL || 'llama-3.1-8b-instant',
      process.env.HEAVY_MODEL || 'llama-3.3-70b-versatile',
      process.env.MODEL_TEMPERATURE || '0.0',
      process.env.RETRIES || '3',
      process.env.TIMEOUT_MS || '120000',
      process.env.CONCURRENCY_LIMIT || '6',
      process.env.GITHUB_CONCURRENCY_LIMIT || '6',
      process.env.API_BASE_URL || 'https://api.groq.com/openai/v1',
      process.env.LANGUAGE || 'en-US',
      true,
      parseSeverityLevel(process.env.MINIMUM_SEVERITY),
      process.env.MIN_CONFIDENCE || '0',
      process.env.DENSE_MODE || 'false',
      process.env.SHOW_IMPACT_ANALYSIS || 'true'
    )
  }

  // 1. Event Listeners for PR Audit
  app.on(
    [
      'pull_request.opened',
      'pull_request.synchronize',
      'pull_request.reopened'
    ],
    async context => {
      const {payload} = context

      // Skip audits for PRs opened by bots to prevent recursive loops
      if (payload.pull_request.user.type === 'Bot') {
        app.log.info(
          `Skipping audit for PR #${payload.pull_request.number} because it was opened by a bot (${payload.pull_request.user.login})`
        )
        return
      }

      app.log.info(
        `Received ${context.name}.${payload.action} for PR #${payload.pull_request.number}`
      )

      try {
        const options = getOptions()
        const prompts = new Prompts()

        // Create a unique temporary directory for this audit
        const tempDir = join(
          process.cwd(),
          `tmp_${payload.pull_request.id}_${Date.now()}`
        )

        // Create a safe, isolated execution context
        await als.run(
          {
            probotContext: context,
            octokit: context.octokit,
            repo: context.repo(),
            workingDir: tempDir
          },
          async () => {
            try {
              // Clone the repo locally so Git commands work
              await checkoutRepo(tempDir)

              // Initialize shims
              setOctokit(context.octokit)

              // Trigger the main PRIX Audit
              await runAudit(context, options, prompts)
            } finally {
              // Cleanup temp directory
              try {
                rmSync(tempDir, {recursive: true, force: true})
              } catch (cleanupErr) {
                app.log.error(`Failed to cleanup ${tempDir}: ${cleanupErr}`)
              }
            }
          }
        )

        app.log.info(
          `Successfully processed audit for PR #${payload.pull_request.number}`
        )
      } catch (err: any) {
        app.log.error(
          `Failed to process audit for PR #${payload.pull_request.number}: ${err.message}`
        )
        // Log specific reason without crashing as per requirements
      }
    }
  )

  // 2. Event Listener for "Chat with Bot" (Reply to comments) and Reaction Feedback
  // Handles both chat replies AND reaction capture for PR comments
  app.on('pull_request_review_comment.created', async context => {
    const {payload} = context

    app.log.info(
      `Received ${context.name}.${payload.action} for comment ${payload.comment.id}`
    )

    const isBotComment = payload.comment?.user?.type === 'Bot'

    try {
      // 2a. Chat with Bot handler (skip bot's own comments)
      if (!isBotComment) {
        const options = getOptions()
        const prompts = new Prompts()

        await als.run(
          {
            probotContext: context,
            octokit: context.octokit,
            repo: context.repo()
          },
          async () => {
            setOctokit(context.octokit)
            await runChat(context, options, prompts)
          }
        )

        app.log.info(
          `Successfully processed chat reply for comment ${payload.comment.id}`
        )
      }

      // 2b. Reaction Feedback handler (captures 👍/❤️ as acceptance, 👀/-1 as rejection)
      if (!isBotComment) {
        await als.run(
          {
            probotContext: context,
            octokit: context.octokit,
            repo: context.repo()
          },
          async () => {
            setOctokit(context.octokit)

            const pullNumber = payload.pull_request?.number
            if (pullNumber) {
              await feedbackCapture.checkReactionFeedback(pullNumber)
              app.log.info(`Processed reaction feedback for PR #${pullNumber}`)
            }
          }
        )
      }
    } catch (err: any) {
      app.log.error(
        `Failed to process pull_request_review_comment: ${err.message}`
      )
    }
  })

  // 4. Event Listener for PR Review Submission
  // Tracks when a review is submitted to monitor suggestion acceptance
  app.on('pull_request_review.submitted', async context => {
    const {payload} = context

    app.log.info(
      `Received review submitted for PR #${payload.pull_request?.number}, review ID: ${payload.review?.id}`
    )

    try {
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)

          const pullNumber = payload.pull_request?.number
          const reviewId = payload.review?.id
          const commitId = payload.review?.commit_id

          if (pullNumber && reviewId && commitId) {
            await feedbackCapture.trackReviewSubmission(
              pullNumber,
              reviewId,
              commitId
            )
            app.log.info(`Tracked review submission: PR #${pullNumber}`)
          }
        }
      )
    } catch (err: any) {
      app.log.error(`Failed to track review submission: ${err.message}`)
    }
  })

  // 5. Event Listener for Reaction on Issues (for standalone issue comments)
  app.on('issue_comment.created', async context => {
    const {payload} = context

    // Only process user comments (not bot comments)
    if (payload.comment?.user?.type === 'Bot') {
      return
    }

    try {
      await als.run(
        {
          probotContext: context,
          octokit: context.octokit,
          repo: context.repo()
        },
        async () => {
          setOctokit(context.octokit)

          // Check for feedback reactions on issue comments
          const {data: reactions} =
            await context.octokit.reactions.listForIssueComment({
              owner: context.repo().owner,
              repo: context.repo().repo,
              // eslint-disable-next-line camelcase
              comment_id: payload.comment.id
            })

          for (const reaction of reactions) {
            if (reaction.content === '+1' || reaction.content === 'heart') {
              feedbackTracker.recordFeedback({
                patternType: 'general',
                severity: 'info',
                filenamePattern: 'issue',
                repoSlug: context.repo().repo,
                teamId: context.repo().owner,
                confidence: 50,
                feedbackType: 'accepted',
                commentId: String(payload.comment.id)
              })
            } else if (
              reaction.content === '-1' ||
              reaction.content === 'eyes'
            ) {
              feedbackTracker.recordFeedback({
                patternType: 'general',
                severity: 'info',
                filenamePattern: 'issue',
                repoSlug: context.repo().repo,
                teamId: context.repo().owner,
                confidence: 50,
                feedbackType: 'rejected',
                commentId: String(payload.comment.id)
              })
            }
          }
        }
      )
    } catch (err: any) {
      app.log.error(`Failed to process issue reaction feedback: ${err.message}`)
    }
  })
}
