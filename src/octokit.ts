import {Octokit} from '@octokit/rest'
import {als} from './context'

const warning = console.warn

function createSafeOctokitFallback(): any {
  const handler = {
    get(_target: any, prop: string) {
      warning(`Octokit accessed outside of context: ${String(prop)}`)
      return () => {
        throw new Error(
          `Octokit.${String(
            prop
          )} is not available outside of an isolated context. Use als.run() to wrap your code.`
        )
      }
    }
  }
  return new Proxy({}, handler)
}

const safeFallback = createSafeOctokitFallback()

export const octokit = new Proxy({} as Octokit, {
  get(target, prop) {
    const context = als.getStore()
    if (!context || !context.octokit) {
      warning(
        `Octokit accessed outside of an isolated context. Property: ${String(
          prop
        )}`
      )
      return (safeFallback as any)[prop]
    }
    return (context.octokit as any)[prop]
  }
})

export function setOctokit(newOctokit: any) {}
