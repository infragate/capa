import { spinner } from '@clack/prompts'
import { isHeadless, isInteractive, isJson, isQuiet, isVerbose } from './flags'

export interface TaskWrapper {
  title: string
  output: string
  skip: (reason?: string) => void
}

export interface Task<Ctx = unknown> {
  title: string
  enabled?: ((ctx: Ctx) => boolean | Promise<boolean>) | boolean
  task: (ctx: Ctx, task: TaskWrapper) => unknown | Promise<unknown>
}

/** Receives task progress instead of the terminal (the server's in-process installs). */
export interface TaskReporter {
  start(title: string): void
  output(title: string, output: string): void
  end(title: string, status: 'done' | 'skipped' | 'failed', detail?: string): void
}

export interface RunTasksOptions {
  exitOnError?: boolean
  /** Called for a task that threw when `exitOnError` is false, so callers can record it. */
  onError?: (title: string, err: unknown) => void
  /** Errors that stop the run even when `exitOnError` is false. */
  isFatal?: (err: unknown) => boolean
  /** Report progress here instead of the terminal, without reading the global CLI flags. */
  reporter?: TaskReporter
}

function formatLive(title: string, output: string): string {
  return output ? `${title} — ${output}` : title
}

async function resolveEnabled<Ctx>(
  enabled: Task<Ctx>['enabled'],
  ctx: Ctx,
): Promise<boolean> {
  if (enabled === undefined) return true
  if (typeof enabled === 'function') return !!(await enabled(ctx))
  return !!enabled
}

// Move up 2 lines (over `◇`/`▲` + the `│` connector) and clear to end of
// screen, so the caller's next line renders on a clean slate.
function eraseSpinnerLines(): void {
  process.stdout.write('\x1b[2A\x1b[J')
}

export async function runTasks<Ctx = Record<string, unknown>>(
  tasks: Task<Ctx>[],
  options: RunTasksOptions = {},
  initialCtx?: Ctx,
): Promise<Ctx> {
  const ctx = (initialCtx ?? ({} as Ctx)) as Ctx
  const exitOnError = options.exitOnError ?? true
  const stopOn = (err: unknown) => exitOnError || !!options.isFatal?.(err)

  if (options.reporter) {
    return runLinear(tasks, ctx, stopOn, options.onError, options.reporter)
  }

  const useSpinner =
    isInteractive() &&
    !isJson() &&
    !isQuiet() &&
    !isVerbose() &&
    !isHeadless() &&
    !process.env.CI

  if (!useSpinner) {
    const print = !isJson() && !isQuiet()
    return runLinear(tasks, ctx, stopOn, options.onError, print ? consoleReporter : null)
  }

  let s = spinner()
  let started = false
  let currentTitle = ''
  let currentOutput = ''

  const startOrUpdate = (text: string) => {
    if (!started) {
      s.start(text)
      started = true
    } else {
      s.message(text)
    }
  }

  for (const taskDef of tasks) {
    if (!(await resolveEnabled(taskDef.enabled, ctx))) continue

    currentTitle = taskDef.title
    currentOutput = ''
    let skipped = false

    startOrUpdate(formatLive(currentTitle, currentOutput))

    const wrapper: TaskWrapper = {
      get title() {
        return currentTitle
      },
      set title(t: string) {
        currentTitle = t
        s.message(formatLive(currentTitle, currentOutput))
      },
      get output() {
        return currentOutput
      },
      set output(o: string) {
        currentOutput = o
        s.message(formatLive(currentTitle, currentOutput))
      },
      skip(_reason?: string) {
        skipped = true
      },
    }

    try {
      await taskDef.task(ctx, wrapper)
    } catch (err) {
      s.error(currentTitle)
      started = false
      if (stopOn(err)) throw err
      options.onError?.(currentTitle, err)
      s = spinner()
      continue
    }

    void skipped
  }

  if (started) {
    s.stop()
    eraseSpinnerLines()
  }

  return ctx
}

const consoleReporter: TaskReporter = {
  start: (title) => console.log(`❯ ${title}`),
  output: (_title, output) => console.log(`  › ${output}`),
  end: (title, status, detail) => {
    if (status === 'failed') console.log(`✖ ${title}`)
    else if (status === 'skipped') console.log(`◯ ${detail ? `${title} (${detail})` : title}`)
    else console.log(`✔ ${title}`)
  },
}

async function runLinear<Ctx>(
  tasks: Task<Ctx>[],
  ctx: Ctx,
  stopOn: (err: unknown) => boolean,
  onError: ((title: string, err: unknown) => void) | undefined,
  reporter: TaskReporter | null,
): Promise<Ctx> {
  for (const taskDef of tasks) {
    if (!(await resolveEnabled(taskDef.enabled, ctx))) continue

    let title = taskDef.title
    let skipped = false
    let skipReason = ''

    reporter?.start(title)

    const wrapper: TaskWrapper = {
      get title() {
        return title
      },
      set title(t: string) {
        title = t
      },
      output: '',
      skip(reason?: string) {
        skipped = true
        skipReason = reason ?? ''
      },
    } as TaskWrapper
    Object.defineProperty(wrapper, 'output', {
      get: () => '',
      set: (o: string) => {
        if (o) reporter?.output(title, o)
      },
    })

    try {
      await taskDef.task(ctx, wrapper)
    } catch (err) {
      reporter?.end(title, 'failed', err instanceof Error ? err.message : String(err))
      if (stopOn(err)) throw err
      onError?.(title, err)
      continue
    }

    reporter?.end(title, skipped ? 'skipped' : 'done', skipReason || undefined)
  }

  return ctx
}
