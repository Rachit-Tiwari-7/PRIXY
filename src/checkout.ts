import {prixExec} from './utils'
import {mkdirSync, existsSync, rmSync, writeFileSync} from 'fs'
import {join} from 'path'
import {getCurrentContext} from './context'

export interface CheckoutOptions {
  sparse?: boolean
  files?: string[]
}

export const checkoutRepo = async (
  tempDir: string,
  options: CheckoutOptions = {}
): Promise<string> => {
  const ctx = getCurrentContext()
  if (!ctx) throw new Error('No context available for checkout')

  const {owner, repo} = ctx.repo
  const installationId = ctx.probotContext.payload.installation.id

  const tokenResp =
    await ctx.probotContext.octokit.apps.createInstallationAccessToken({
      installation_id: installationId
    })
  const token = tokenResp.data.token

  if (!token) {
    throw new Error(
      'Failed to create installation access token: token is undefined'
    )
  }

  const cloneUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`
  const headBranch = ctx.probotContext.payload.pull_request.head.ref
  const headSha = ctx.probotContext.payload.pull_request.head.sha

  if (existsSync(tempDir)) {
    rmSync(tempDir, {recursive: true, force: true})
  }
  mkdirSync(tempDir, {recursive: true})

  console.log(`Cloning ${owner}/${repo} into ${tempDir}...`)

  if (options.sparse && options.files && options.files.length > 0) {
    console.log(`Using sparse checkout for ${options.files.length} files...`)

    prixExec(`git clone --no-checkout --depth 1 ${cloneUrl} .`, {
      cwd: tempDir,
      stdio: 'pipe'
    })
    prixExec(`git fetch origin ${headSha} --depth 1`, {cwd: tempDir})

    const sparseConfig = options.files.join('\n')
    writeFileSync(join(tempDir, '.git/info/sparse-checkout'), sparseConfig)

    prixExec(`git config core.sparseCheckout true`, {cwd: tempDir})
    prixExec(`git checkout ${headSha}`, {cwd: tempDir})
  } else {
    console.log(`Cloning ${owner}/${repo} with depth 1...`)
    prixExec(`git clone --no-checkout --depth 1 ${cloneUrl} .`, {
      cwd: tempDir,
      stdio: 'pipe'
    })
    prixExec(`git fetch origin ${headSha} --depth 1`, {cwd: tempDir})
    prixExec(`git checkout ${headSha}`, {cwd: tempDir})
  }

  prixExec(`git config user.name "PRIX AI Auditor"`, {cwd: tempDir})
  prixExec(`git config user.email "bot@prix.ai"`, {cwd: tempDir})

  return tempDir
}
