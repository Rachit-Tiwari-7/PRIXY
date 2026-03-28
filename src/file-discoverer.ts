import {readdirSync, statSync, existsSync} from 'fs'
import {join, extname} from 'path'

export interface FileFilter {
  include?: string[]
  exclude?: string[]
  maxDepth?: number
}

export interface DiscoveredFile {
  path: string
  relativePath: string
  extension: string
  size: number
  mtime: number
}

const DEFAULT_EXCLUDES = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'coverage',
  '.nyc_output',
  '.next',
  '.nuxt',
  '__pycache__',
  '.pytest_cache',
  'target',
  'bin',
  'obj',
  'vendor',
  '.venv',
  'env'
])

const PLATFORM_FILE_PROTOCOL = typeof window !== 'undefined'

export class FileDiscoverer {
  private excludePatterns: Set<string>
  private includeExtensions: Set<string>

  constructor(
    excludePatterns: string[] = [],
    includeExtensions: string[] = [
      '.ts',
      '.tsx',
      '.js',
      '.jsx',
      '.go',
      '.py',
      '.rs',
      '.cpp',
      '.c',
      '.h',
      '.hpp',
      '.java'
    ]
  ) {
    this.excludePatterns = new Set([...DEFAULT_EXCLUDES, ...excludePatterns])
    this.includeExtensions = new Set(
      includeExtensions.map(e => e.toLowerCase())
    )
  }

  discover(rootPath: string, filter?: FileFilter): DiscoveredFile[] {
    if (!existsSync(rootPath)) {
      console.warn(`Path does not exist: ${rootPath}`)
      return []
    }

    const results: DiscoveredFile[] = []
    this.discoverRecursive(
      rootPath,
      rootPath,
      results,
      0,
      filter?.maxDepth || 50
    )

    return results
  }

  private discoverRecursive(
    rootPath: string,
    currentPath: string,
    results: DiscoveredFile[],
    depth: number,
    maxDepth: number
  ): void {
    if (depth > maxDepth) return

    let entries: string[] = []

    try {
      entries = readdirSync(currentPath)
    } catch (e) {
      return
    }

    for (const entry of entries) {
      if (entry.startsWith('.') && entry !== '.gitignore') continue

      if (this.excludePatterns.has(entry)) continue

      const fullPath = join(currentPath, entry)

      let stat = null
      try {
        stat = statSync(fullPath)
      } catch {
        continue
      }

      if (stat.isDirectory()) {
        this.discoverRecursive(rootPath, fullPath, results, depth + 1, maxDepth)
      } else if (stat.isFile()) {
        const ext = extname(entry).toLowerCase()

        if (this.includeExtensions.has(ext)) {
          const relativePath = this.getRelativePath(rootPath, fullPath)
          results.push({
            path: fullPath,
            relativePath,
            extension: ext,
            size: stat.size,
            mtime: stat.mtimeMs
          })
        }
      }
    }
  }

  private getRelativePath(root: string, full: string): string {
    const normalize = (p: string) => p.replace(/\\/g, '/')
    const rootNorm = normalize(root)
    const fullNorm = normalize(full)

    if (fullNorm.startsWith(rootNorm)) {
      const relative = fullNorm.substring(rootNorm.length)
      return relative.startsWith('/') ? relative.substring(1) : relative
    }
    return fullNorm
  }

  filterByExtensions(
    files: DiscoveredFile[],
    extensions: string[]
  ): DiscoveredFile[] {
    const extSet = new Set(extensions.map(e => e.toLowerCase()))
    return files.filter(f => extSet.has(f.extension))
  }

  groupByExtension(files: DiscoveredFile[]): Map<string, DiscoveredFile[]> {
    const groups = new Map<string, DiscoveredFile[]>()

    for (const file of files) {
      if (!groups.has(file.extension)) {
        groups.set(file.extension, [])
      }
      groups.get(file.extension)!.push(file)
    }

    return groups
  }
}

export function createFileDiscoverer(
  excludePatterns?: string[],
  includeExtensions?: string[]
): FileDiscoverer {
  return new FileDiscoverer(excludePatterns, includeExtensions)
}

export function discoverFiles(
  rootPath: string,
  options?: {
    include?: string[]
    exclude?: string[]
    maxDepth?: number
  }
): DiscoveredFile[] {
  const discoverer = new FileDiscoverer(options?.exclude, options?.include)
  return discoverer.discover(rootPath, {maxDepth: options?.maxDepth})
}
