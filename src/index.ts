import { actionIcons } from "./actionIcons"
import { ChildProcess, execFile, spawn } from "child_process"
import { randomUUID } from "crypto"
import { ActionContext, Context, Plugin, PluginInitParams, PublicAPI, Query, RestoreQueryResultRequest, Result, ResultAction } from "@wox-launcher/wox-plugin"
import { AwakeRequest, AwakeSession, buildLaunchPlan, buildScreenOffPlan, detectPlatform, formatCountdown, formatElapsed, formatTime, parseDurationInput, resolveBackend } from "./awake"

const ACTIVE_ICON = {
  ImageType: "relative" as const,
  ImageData: "images/app.svg"
}
const IDLE_ICON = {
  ImageType: "relative" as const,
  ImageData: "images/light_off.svg"
}

type ResidencyAPI = {
  AcquireKeepAlive?(ctx: Context, option: { Key: string; Reason: string }): Promise<{ Success: boolean; LeaseID: string; ErrMsg: string }>
  ReleaseKeepAlive?(ctx: Context, option: { LeaseID: string }): Promise<unknown>
}
let api: PublicAPI & ResidencyAPI
let statusContext: Context | null = null
let awakeProcess: ChildProcess | null = null
let awakeSession: AwakeSession | null = null
let awakeRunId = 0
let activeLeaseId: string | null = null
let widgetActionPending = false
let countdownTimer: NodeJS.Timeout | null = null
let currentStatusResultId: string | null = null

function currentIcon(): typeof ACTIVE_ICON {
  return awakeSession === null ? IDLE_ICON : ACTIVE_ICON
}

async function t(ctx: Context, key: string, vars: Record<string, string> = {}): Promise<string> {
  let raw = key
  try {
    raw = await api.GetTranslation(ctx, key)
  } catch {
    raw = key
  }

  let result = raw
  for (const name in vars) {
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      result = result.replace(new RegExp(`\\{${name}\\}`, "g"), vars[name])
    }
  }

  return result
}

async function formatLocalizedDuration(ctx: Context, durationMs: number): Promise<string> {
  const totalMinutes = Math.max(1, Math.round(durationMs / (60 * 1000)))
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  const parts: string[] = []

  if (days > 0) {
    parts.push(await t(ctx, days === 1 ? "duration_day_one" : "duration_day_other", { count: String(days) }))
  }

  if (hours > 0) {
    parts.push(await t(ctx, hours === 1 ? "duration_hour_one" : "duration_hour_other", { count: String(hours) }))
  }

  if (minutes > 0 && days === 0) {
    parts.push(await t(ctx, minutes === 1 ? "duration_minute_one" : "duration_minute_other", { count: String(minutes) }))
  }

  if (parts.length === 0) {
    return t(ctx, "duration_minute_one", { count: "1" })
  }

  return parts.join(await t(ctx, "duration_joiner"))
}

async function backendUnavailableMessage(ctx: Context): Promise<string> {
  const platform = detectPlatform()
  if (platform === "darwin") {
    return t(ctx, "backend_unavailable_darwin")
  }
  if (platform === "windows") {
    return t(ctx, "backend_unavailable_windows")
  }
  return t(ctx, "backend_unavailable_linux")
}

async function safeLog(ctx: Context, level: "Info" | "Error" | "Debug" | "Warning", message: string): Promise<void> {
  try {
    await api.Log(ctx, level, message)
  } catch {
    // Ignore logging failures to keep the plugin responsive.
  }
}

function stopCountdownTimer(): void {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer)
    countdownTimer = null
  }
}

async function buildStatusTails(ctx: Context, session: AwakeSession | null, now: number = Date.now()): Promise<Result["Tails"]> {
  if (session === null) {
    return [{ Type: "text", Text: await t(ctx, "status_idle_short") }]
  }

  if (session.endsAt === null) {
    return [
      { Type: "text", Text: await t(ctx, "elapsed_time", { duration: formatElapsed(session.startedAt, now) }) },
      { Type: "text", Text: await t(ctx, "until_stopped_short") }
    ]
  }

  return [
    { Type: "text", Text: await t(ctx, "elapsed_time", { duration: formatElapsed(session.startedAt, now) }) },
    { Type: "text", Text: formatCountdown(session.endsAt, now) }
  ]
}

async function formatSessionSummary(ctx: Context, session: AwakeSession): Promise<string> {
  if (session.endsAt === null) {
    return t(ctx, "session_summary_indefinite", {
      startedAt: formatTime(session.startedAt)
    })
  }

  return t(ctx, "session_summary_timed", {
    endsAt: formatTime(session.endsAt)
  })
}

async function updateResult(ctx: Context, resultId: string): Promise<void> {
  const currentResult = await api.GetUpdatableResult(ctx, resultId)
  if (currentResult === null) {
    return
  }

  const statusResult = await buildStatusResult(ctx, resolveBackend(detectPlatform()), resultId)
  await api.UpdateResult(ctx, {
    Id: resultId,
    Title: statusResult.Title,
    SubTitle: statusResult.SubTitle,
    Icon: statusResult.Icon,
    Tails: statusResult.Tails,
    Actions: statusResult.Actions
  })
}

async function cleanupAwakeProcess(ctx: Context): Promise<boolean> {
  if (awakeProcess === null) {
    return false
  }

  const lease = activeLeaseId
  activeLeaseId = null
  const currentProcess = awakeProcess
  awakeRunId += 1
  awakeProcess = null
  awakeSession = null
  stopCountdownTimer()

  if (!currentProcess.killed) {
    currentProcess.kill()
  }

  if (lease) await api.ReleaseKeepAlive?.(ctx, { LeaseID: lease })
  await safeLog(ctx, "Info", "Stopped awake session")
  return true
}

async function startAwakeSession(ctx: Context, request: AwakeRequest): Promise<AwakeSession> {
  const platform = detectPlatform()
  const plan = buildLaunchPlan(platform, request, process.pid)

  await cleanupAwakeProcess(ctx)

  const runId = ++awakeRunId
  const lease = await api.AcquireKeepAlive?.(ctx, { Key: "awake-" + runId, Reason: "Keep this computer awake" })
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(plan.command, plan.args, {
      stdio: "ignore",
      windowsHide: true
    })
  } catch (error) {
    if (lease?.Success) await api.ReleaseKeepAlive?.(ctx, { LeaseID: lease.LeaseID })
    throw error
  }

  activeLeaseId = lease?.Success ? lease.LeaseID : null
  awakeProcess = child

  const startedAt = Date.now()
  awakeSession = {
    backend: plan.backend,
    platform,
    startedAt,
    endsAt: request.durationMs === null ? null : startedAt + request.durationMs
  }

  child.once("error", async error => {
    if (awakeRunId !== runId) {
      return
    }
    awakeProcess = null
    awakeSession = null
    activeLeaseId = null
    stopCountdownTimer()
    if (lease?.Success) await api.ReleaseKeepAlive?.(ctx, { LeaseID: lease.LeaseID })
    await safeLog(ctx, "Error", `Failed to start awake session: ${error.message}`)
  })

  child.once("exit", async (code, signal) => {
    if (awakeRunId !== runId) {
      return
    }
    awakeProcess = null
    awakeSession = null
    activeLeaseId = null
    stopCountdownTimer()
    if (lease?.Success) await api.ReleaseKeepAlive?.(ctx, { LeaseID: lease.LeaseID })
    await safeLog(ctx, "Info", `Awake session exited with code=${String(code)} signal=${String(signal)}`)
    if (statusContext !== null && currentStatusResultId !== null) {
      await updateResult(statusContext, currentStatusResultId)
    }
  })

  await safeLog(ctx, "Info", `Started awake session with backend ${plan.backend}`)
  return awakeSession
}

async function buildStatusResult(ctx: Context, backend = resolveBackend(detectPlatform()), resultId: string): Promise<Result> {
  const unavailable = awakeSession === null && !backend.available
  const actions: ResultAction[] = []

  if (!unavailable) {
    if (awakeSession === null) {
      actions.push({
        Name: await t(ctx, "action_start"),
        Icon: actionIcons.clock,
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          await runStart(
            innerCtx,
            {
              durationMs: null
            },
            actionContext.ResultId
          )
        }
      })
      actions.push({
        Name: await t(ctx, "action_start_indefinitely"),
        Icon: actionIcons.infinity,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          await runStart(
            innerCtx,
            {
              durationMs: null
            },
            actionContext.ResultId
          )
        }
      })
    } else {
      actions.push({
        Name: await t(ctx, "action_stop"),
        Icon: actionIcons.stop,
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          await runStop(innerCtx, actionContext.ResultId)
        }
      })
      actions.push({
        Name: await t(ctx, "action_restart"),
        Icon: actionIcons.update,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          await runStart(
            innerCtx,
            {
              durationMs: null
            },
            actionContext.ResultId
          )
        }
      })
    }
  }

  return {
    Id: resultId,
    Score: 100,
    IdentityKey: "status",
    Restore: {
      Data: { kind: "status" },
      Dynamic: true
    },
    Title: awakeSession === null ? await t(ctx, "title_idle") : await t(ctx, "title_active"),
    SubTitle: unavailable ? await backendUnavailableMessage(ctx) : awakeSession === null ? await t(ctx, "subtitle_idle") : await formatSessionSummary(ctx, awakeSession),
    Icon: currentIcon(),
    Tails: unavailable ? [{ Type: "text", Text: await t(ctx, "status_unavailable_short") }] : await buildStatusTails(ctx, awakeSession),
    Actions: actions
  }
}

function restartCountdownTimer(): void {
  stopCountdownTimer()
  if (awakeSession === null || statusContext === null || currentStatusResultId === null) {
    return
  }

  countdownTimer = setInterval(() => {
    if (statusContext !== null && currentStatusResultId !== null) {
      void updateResult(statusContext, currentStatusResultId)
    }
  }, 1000)
}

async function runStart(ctx: Context, request: AwakeRequest, resultId: string): Promise<void> {
  const backend = resolveBackend(detectPlatform())
  if (!backend.available) {
    await api.Notify(ctx, await backendUnavailableMessage(ctx))
    return
  }

  try {
    const session = await startAwakeSession(ctx, request)
    currentStatusResultId = resultId
    statusContext = ctx
    restartCountdownTimer()

    const durationText = session.endsAt === null ? await t(ctx, "until_you_stop_it") : await formatLocalizedDuration(ctx, session.endsAt - session.startedAt)
    const notification = await t(ctx, "notify_started", { duration: durationText })

    await api.Notify(ctx, notification)
    await updateResult(ctx, resultId)
  } catch (error) {
    const message = error instanceof Error ? error.message : await t(ctx, "notify_unable_to_start")
    await safeLog(ctx, "Error", message)
    await api.Notify(ctx, message)
  }
}

async function runStop(ctx: Context, resultId: string): Promise<void> {
  currentStatusResultId = resultId
  statusContext = ctx
  const stopped = await cleanupAwakeProcess(ctx)
  await api.Notify(ctx, stopped ? await t(ctx, "notify_stopped") : await t(ctx, "notify_already_idle"))
  await updateResult(ctx, resultId)
}

async function buildScreenOffResult(ctx: Context): Promise<Result> {
  return {
    Id: randomUUID(),
    IdentityKey: "command:screen-off",
    Restore: {
      Data: { kind: "screen-off" },
      Dynamic: false
    },
    Title: await t(ctx, "screen_off_title"),
    SubTitle: await t(ctx, "screen_off_subtitle"),
    Icon: IDLE_ICON,
    Actions: [
      {
        Name: await t(ctx, "action_screen_off"),
        Icon: actionIcons.screenOff,
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context) => {
          const plan = buildScreenOffPlan(detectPlatform(), process.env)
          if (plan === null) {
            await api.Notify(innerCtx, await t(innerCtx, "notify_screen_off_unsupported"))
            return
          }
          await api.HideApp(innerCtx)
          // Let the activation key be released before turning off the display.
          await new Promise(resolve => setTimeout(resolve, 1000))
          execFile(plan.command, plan.args, { windowsHide: true }, async error => {
            if (error) {
              await safeLog(innerCtx, "Error", `Failed to turn off screen: ${error.message}`)
              await api.Notify(innerCtx, await t(innerCtx, "notify_screen_off_failed"))
            }
          })
        }
      }
    ]
  }
}

async function buildStopResult(ctx: Context, resultId: string): Promise<Result> {
  return {
    Id: resultId,
    IdentityKey: "command:stop",
    Restore: {
      Data: { kind: "stop" },
      Dynamic: false
    },
    Title: await t(ctx, "stop_title"),
    SubTitle: await t(ctx, "stop_subtitle"),
    Icon: currentIcon(),
    Actions: [
      {
        Name: await t(ctx, "action_stop"),
        Icon: actionIcons.stop,
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          await runStop(innerCtx, actionContext.ResultId)
        }
      }
    ]
  }
}

async function buildToggleResult(ctx: Context, resultId: string): Promise<Result> {
  return {
    Id: resultId,
    IdentityKey: "command:toggle",
    Restore: {
      Data: { kind: "toggle" },
      Dynamic: false
    },
    Title: awakeSession === null ? await t(ctx, "toggle_start_title") : await t(ctx, "toggle_stop_title"),
    SubTitle: awakeSession === null ? await t(ctx, "toggle_start_subtitle") : await t(ctx, "toggle_stop_subtitle"),
    Icon: currentIcon(),
    Actions: [
      {
        Name: await t(ctx, "action_toggle"),
        Icon: actionIcons.toggle,
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          if (awakeSession !== null) {
            await runStop(innerCtx, actionContext.ResultId)
            return
          }

          await runStart(
            innerCtx,
            {
              durationMs: null
            },
            actionContext.ResultId
          )
        }
      }
    ]
  }
}

async function buildStartResult(ctx: Context, resultId: string, durationMs: number | null): Promise<Result> {
  return {
    Id: resultId,
    IdentityKey: durationMs === null ? "start:indefinite" : `start:duration:${durationMs}`,
    Restore: {
      Data: durationMs === null ? { kind: "start" } : { kind: "start", durationMs: String(durationMs) },
      Dynamic: false
    },
    Title: durationMs === null ? await t(ctx, "start_until_stopped_title") : await t(ctx, "start_for_duration_title", { duration: await formatLocalizedDuration(ctx, durationMs) }),
    SubTitle: awakeSession === null ? await t(ctx, "start_new_subtitle") : await t(ctx, "start_replace_subtitle"),
    Icon: currentIcon(),
    Actions: [
      {
        Name: await t(ctx, "action_start"),
        Icon: actionIcons.clock,
        IsDefault: true,
        PreventHideAfterAction: true,
        Action: async (innerCtx: Context, actionContext: ActionContext) => {
          await runStart(
            innerCtx,
            {
              durationMs
            },
            actionContext.ResultId
          )
        }
      }
    ]
  }
}

async function buildResults(ctx: Context, query: Query): Promise<Result[]> {
  const command = (query.Command || "").trim().toLowerCase()
  const search = query.Search.trim().toLowerCase()
  const parsedDuration = parseDurationInput(search)
  const backend = resolveBackend(detectPlatform())
  const resultId = randomUUID()
  let result: Result
  let isStatusResult = false

  if (!search && !command) {
    result = await buildStatusResult(ctx, backend, resultId)
    isStatusResult = true
  } else if (command === "off" || command === "stop" || search === "off" || search === "stop") {
    result = await buildStopResult(ctx, resultId)
  } else if (command === "toggle" || search === "toggle") {
    result = await buildToggleResult(ctx, resultId)
  } else if (command === "on") {
    const durationMs = parsedDuration === null ? null : parsedDuration.durationMs
    result = await buildStartResult(ctx, resultId, durationMs)
  } else if (parsedDuration !== null) {
    result = await buildStartResult(ctx, resultId, parsedDuration.durationMs)
  } else {
    result = await buildStatusResult(ctx, backend, resultId)
    isStatusResult = true
  }

  if ((!search && !command) || (!command && ["screen", "display", "屏幕", "关闭屏幕"].includes(search))) {
    const screenResult = await buildScreenOffResult(ctx)
    if (search) {
      stopCountdownTimer()
      return [screenResult]
    }
    currentStatusResultId = resultId
    statusContext = ctx
    restartCountdownTimer()
    return [result, screenResult]
  }
  if (isStatusResult) {
    currentStatusResultId = resultId
    statusContext = ctx
    restartCountdownTimer()
  } else {
    stopCountdownTimer()
  }
  return [result]
}

export const plugin: Plugin = {
  init: async (ctx: Context, initParams: PluginInitParams) => {
    api = initParams.API
    await api.OnUnload(ctx, async unloadCtx => {
      await cleanupAwakeProcess(unloadCtx)
    })
    await safeLog(ctx, "Info", "Awake plugin initialized")
  },

  async getWidgetSnapshots(ctx, { Instances }) {
    const session = awakeSession
    const available = session !== null || resolveBackend(detectPlatform()).available
    const status = session
      ? { Title: "i18n:title_active", Description: await formatSessionSummary(ctx, session) }
      : available
        ? { Title: "i18n:title_idle", Description: "i18n:subtitle_idle" }
        : { Title: "i18n:status_unavailable_short", Description: await backendUnavailableMessage(ctx) }
    const actions = session ? [{ Id: "stop/" + session.startedAt, Title: "i18n:action_stop" }] : available ? [{ Id: "start", Title: "i18n:action_start_indefinitely" }] : []
    return { Snapshots: Instances.filter(r => r.WidgetId === "awake-status").map(r => ({ InstanceId: r.InstanceId, Status: status, Actions: actions })) }
  },

  async runWidgetAction(ctx, { WidgetId, ActionId }) {
    if (WidgetId !== "awake-status" || widgetActionPending) return { Success: false }
    widgetActionPending = true
    try {
      if (ActionId === "start" && awakeSession === null) {
        await startAwakeSession(ctx, { durationMs: null })
        return { Success: true }
      }
      if (awakeSession && ActionId === "stop/" + awakeSession.startedAt) return { Success: await cleanupAwakeProcess(ctx) }
      return { Success: false }
    } finally {
      widgetActionPending = false
    }
  },

  query: async (ctx: Context, query: Query): Promise<Result[]> => {
    return buildResults(ctx, query)
  },

  restoreQueryResult: async (ctx: Context, request: RestoreQueryResultRequest): Promise<Result | null> => {
    const kind = request.Data?.kind
    if (kind === "status" || (!kind && request.IdentityKey === "status")) {
      const resultId = randomUUID()
      const result = await buildStatusResult(ctx, resolveBackend(detectPlatform()), resultId)
      currentStatusResultId = resultId
      statusContext = ctx
      restartCountdownTimer()
      return result
    }
    if (kind === "stop" || (!kind && request.IdentityKey === "command:stop")) {
      return buildStopResult(ctx, randomUUID())
    }
    if (kind === "toggle" || (!kind && request.IdentityKey === "command:toggle")) {
      return buildToggleResult(ctx, randomUUID())
    }
    if (kind === "screen-off" || (!kind && request.IdentityKey === "command:screen-off")) {
      return buildScreenOffResult(ctx)
    }
    if (kind === "start" || (!kind && (request.IdentityKey === "start:indefinite" || request.IdentityKey.startsWith("start:duration:")))) {
      const rawDuration = request.Data?.durationMs ?? (request.IdentityKey.startsWith("start:duration:") ? request.IdentityKey.slice("start:duration:".length) : undefined)
      if (rawDuration === undefined || rawDuration === "") {
        return buildStartResult(ctx, randomUUID(), null)
      }
      const durationMs = Number(rawDuration)
      if (!Number.isFinite(durationMs) || durationMs <= 0) {
        return null
      }
      return buildStartResult(ctx, randomUUID(), durationMs)
    }
    return null
  }
}
