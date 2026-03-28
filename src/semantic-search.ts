import {Bot} from './bot'
import {prixExec} from './utils'
import {getTokenCount} from './tokenizer'

export interface BugPattern {
  id: string
  title: string
  description: string
  severity: 'critical' | 'major' | 'minor' | 'info'
  files: string[]
  lines: string[]
  fix?: string
  embedding?: number[]
}

export interface SimilarBugResult {
  pattern: BugPattern
  similarity: number
  context: string
}

export class SemanticBugSearch {
  private bugCache: Map<string, BugPattern[]> = new Map()
  private embeddingCache: Map<string, number[]> = new Map()
  private readonly SIMILARITY_THRESHOLD = 0.75
  private readonly MAX_RESULTS = 5

  async searchSimilarBugs(
    codeChange: string,
    filename: string,
    owner: string,
    repo: string,
    bot: Bot
  ): Promise<SimilarBugResult[]> {
    const cachedBugs = await this.getBugHistory(owner, repo)
    if (cachedBugs.length === 0) return []

    const queryEmbedding = await this.getEmbedding(codeChange, bot)
    if (!queryEmbedding) return []

    const scored: SimilarBugResult[] = []

    for (const bug of cachedBugs) {
      let bugEmbedding = this.embeddingCache.get(bug.id)
      if (!bugEmbedding) {
        bugEmbedding = await this.getEmbedding(
          `${bug.title} ${bug.description}`,
          bot
        )
        if (bugEmbedding) {
          this.embeddingCache.set(bug.id, bugEmbedding)
        }
      }

      if (bugEmbedding) {
        const similarity = this.cosineSimilarity(queryEmbedding, bugEmbedding)
        if (similarity >= this.SIMILARITY_THRESHOLD) {
          scored.push({
            pattern: bug,
            similarity,
            context: this.extractRelevantContext(bug, filename)
          })
        }
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity)
    return scored.slice(0, this.MAX_RESULTS)
  }

  private async getBugHistory(
    owner: string,
    repo: string
  ): Promise<BugPattern[]> {
    const cacheKey = `${owner}/${repo}`
    if (this.bugCache.has(cacheKey)) {
      return this.bugCache.get(cacheKey)!
    }

    const bugs: BugPattern[] = []

    try {
      const ghOutput = prixExec(
        `gh issue list --repo ${owner}/${repo} --state all --limit 100 --json number,title,body,labels`,
        {encoding: 'utf8', timeout: 15000}
      )

      const issues = JSON.parse(ghOutput)

      for (const issue of issues) {
        const labels = issue.labels || []
        const hasBugLabel = labels.some(
          (l: any) =>
            l.name.toLowerCase().includes('bug') ||
            l.name.toLowerCase().includes('fix') ||
            l.name.toLowerCase().includes('defect')
        )

        if (
          hasBugLabel ||
          issue.body.toLowerCase().includes('crash') ||
          issue.body.toLowerCase().includes('error') ||
          issue.body.toLowerCase().includes('failure')
        ) {
          bugs.push({
            id: `issue-${issue.number}`,
            title: issue.title,
            description: issue.body || '',
            severity: this.inferSeverity(issue.title, issue.body, labels),
            files: this.extractFiles(issue.body),
            lines: this.extractLines(issue.body),
            fix: this.extractFix(issue.body)
          })
        }
      }
    } catch (e) {
      // gh CLI not available or no access
    }

    try {
      const prOutput = prixExec(
        `gh pr list --repo ${owner}/${repo} --state all --limit 100 --json number,title,body,labels`,
        {encoding: 'utf8', timeout: 15000}
      )

      const prs = JSON.parse(prOutput)

      for (const pr of prs) {
        if (
          pr.title.toLowerCase().includes('fix') ||
          pr.title.toLowerCase().includes('bug') ||
          pr.title.toLowerCase().includes('patch')
        ) {
          bugs.push({
            id: `pr-${pr.number}`,
            title: pr.title,
            description: pr.body || '',
            severity: this.inferSeverity(pr.title, pr.body, pr.labels),
            files: this.extractFiles(pr.body),
            lines: this.extractLines(pr.body),
            fix: this.extractFix(pr.body)
          })
        }
      }
    } catch (e) {
      // gh CLI not available or no access
    }

    try {
      const commitsOutput = prixExec(
        `git log --all --grep="fix\|bug\|crash\|error" --oneline -100`,
        {encoding: 'utf8', timeout: 15000}
      )

      const commitLines = commitsOutput.split('\n').filter(l => l.trim())
      for (const line of commitLines) {
        const match = line.match(/^([a-f0-9]+)\s+(.+)/)
        if (match) {
          bugs.push({
            id: `commit-${match[1].substring(0, 7)}`,
            title: match[2],
            description: line,
            severity: this.inferSeverity(match[2], '', []),
            files: [],
            lines: [],
            fix: match[1]
          })
        }
      }
    } catch (e) {}

    this.bugCache.set(cacheKey, bugs)
    return bugs
  }

  private inferSeverity(
    title: string,
    body: string,
    labels: any[]
  ): BugPattern['severity'] {
    const text = `${title} ${body}`.toLowerCase()

    if (
      labels.some(
        (l: any) =>
          l.name.toLowerCase().includes('critical') ||
          l.name.toLowerCase().includes('p0')
      )
    ) {
      return 'critical'
    }
    if (
      text.includes('security') ||
      text.includes('vulnerability') ||
      text.includes('breach') ||
      text.includes('leak')
    ) {
      return 'critical'
    }
    if (
      text.includes('data loss') ||
      text.includes('corruption') ||
      text.includes('crash')
    ) {
      return 'major'
    }
    if (
      labels.some(
        (l: any) =>
          l.name.toLowerCase().includes('major') ||
          l.name.toLowerCase().includes('p1')
      )
    ) {
      return 'major'
    }
    if (
      labels.some(
        (l: any) =>
          l.name.toLowerCase().includes('minor') ||
          l.name.toLowerCase().includes('p2')
      )
    ) {
      return 'minor'
    }
    return 'info'
  }

  private extractFiles(body: string): string[] {
    const files: string[] = []
    const patterns = [
      /src\/([^\s)]+\.[a-z]+)/gi,
      /lib\/([^\s)]+\.[a-z]+)/gi,
      /([a-zA-Z0-9_/-]+\.[a-z]+):/gi,
      /\*\*(?:changed|modified|file):\s*`([^`]+)`/gi
    ]

    for (const pattern of patterns) {
      let match
      while ((match = pattern.exec(body)) !== null) {
        const file = match[1] || match[0]
        if (!files.includes(file) && !file.includes('node_modules')) {
          files.push(file)
        }
      }
    }

    return files
  }

  private extractLines(body: string): string[] {
    const lines: string[] = []
    const pattern = /(?::)(\d+)(?::|\s)/g
    let match

    while ((match = pattern.exec(body)) !== null) {
      lines.push(match[1])
    }

    return lines
  }

  private extractFix(body: string): string | undefined {
    const fixPatterns = [
      /\*\*Fixed:\*\*[\s\n]+```[\s\S]*?```/,
      /\*\*Solution:\*\*[\s\n]+```[\s\S]*?```/,
      /```(?:fix|solution|patch)[\s\S]*?```/
    ]

    for (const pattern of fixPatterns) {
      const match = body.match(pattern)
      if (match) {
        return match[0].replace(/```[a-z]*\n?/g, '').trim()
      }
    }

    return undefined
  }

  private extractRelevantContext(bug: BugPattern, targetFile: string): string {
    const context: string[] = []

    if (bug.title) {
      context.push(`**Title:** ${bug.title}`)
    }

    if (bug.severity) {
      context.push(`**Severity:** ${bug.severity}`)
    }

    if (bug.files.length > 0) {
      const relevantFiles = bug.files.filter(
        f => f.includes(targetFile) || targetFile.includes(f)
      )
      if (relevantFiles.length > 0) {
        context.push(`**Files:** ${relevantFiles.join(', ')}`)
      }
    }

    if (bug.fix) {
      context.push(`**Fix:** ${bug.fix.substring(0, 200)}...`)
    }

    return context.join(' | ')
  }

  private async getEmbedding(
    text: string,
    bot: Bot
  ): Promise<number[] | undefined> {
    const textHash = this.simpleHash(text)
    if (this.embeddingCache.has(textHash)) {
      return this.embeddingCache.get(textHash)!
    }

    try {
      const [response] = await bot.chat(
        `Generate a semantic embedding vector for the following text. Respond ONLY with a JSON array of 384 numbers representing the embedding. Do not include any other text.\n\nText: ${text.substring(
          0,
          1000
        )}`,
        {}
      )

      const numbers = response
        .replace(/[[\]]/g, '')
        .split(',')
        .map(s => parseFloat(s.trim()))
        .filter(n => !isNaN(n))

      if (numbers.length >= 100) {
        const embedding = numbers.slice(0, 384)
        this.embeddingCache.set(textHash, embedding)
        return embedding
      }
    } catch (e) {
      // Fallback: use TF-IDF-like hashing
    }

    return this.generateFallbackEmbedding(text)
  }

  private generateFallbackEmbedding(text: string): number[] {
    const words = text
      .toLowerCase()
      .split(/\W+/)
      .filter(w => w.length > 2)
    const embedding = new Array(384).fill(0)

    const seedPhrases = [
      'security',
      'bug',
      'crash',
      'memory',
      'leak',
      'null',
      'undefined',
      'race',
      'condition',
      'deadlock',
      'timeout',
      'performance',
      'scalability',
      'api',
      'database',
      'cache',
      'auth',
      'validation',
      'error',
      'exception'
    ]

    for (let i = 0; i < words.length; i++) {
      const word = words[i]
      for (let j = 0; j < seedPhrases.length; j++) {
        if (word.includes(seedPhrases[j])) {
          embedding[(j * 20) % 384] += 1
          embedding[(j * 7 + i) % 384] += 1
        }
      }
    }

    const magnitude = Math.sqrt(
      embedding.reduce((sum, val) => sum + val * val, 0)
    )
    if (magnitude > 0) {
      for (let i = 0; i < embedding.length; i++) {
        embedding[i] /= magnitude
      }
    }

    return embedding
  }

  private cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) return 0

    let dotProduct = 0
    let normA = 0
    let normB = 0

    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i]
      normA += a[i] * a[i]
      normB += b[i] * b[i]
    }

    const denominator = Math.sqrt(normA) * Math.sqrt(normB)
    if (denominator === 0) return 0

    return dotProduct / denominator
  }

  private simpleHash(text: string): string {
    let hash = 0
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i)
      hash = (hash << 5) - hash + char
      hash = hash & hash
    }
    return hash.toString(36)
  }

  formatSimilarBugWarning(results: SimilarBugResult[]): string {
    if (results.length === 0) return ''

    let output = `\n\n---\n### 🔍 Similar Historical Bugs Detected\n\n`

    for (const result of results) {
      const similarityPct = Math.round(result.similarity * 100)

      output += `**⚠️ ${result.pattern.title}** (${similarityPct}% match)\n`
      output += `${result.context}\n`

      if (result.pattern.fix) {
        output += `> **Historical Fix:** \`\`\`\n${result.pattern.fix.substring(
          0,
          300
        )}\n\`\`\`\n`
      }

      output += `---\n`
    }

    output += `*This PR contains patterns similar to ${results.length} historical bug(s). Review the fixes above to avoid repeating the same mistakes.*\n`

    return output
  }
}

export const semanticBugSearch = new SemanticBugSearch()
