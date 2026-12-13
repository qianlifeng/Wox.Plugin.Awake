import { ActionContext, Context, ExecuteResultAction, PublicAPI, Query, Result, WoxImage } from "@wox-launcher/wox-plugin"
import * as childProcess from "child_process"
import { EventEmitter } from "events"
import * as awake from "../awake"
import { buildLaunchPlan, buildScreenOffPlan, formatElapsed } from "../awake"
import { plugin } from "../index"
import { readFileSync } from "fs"
import { join } from "path"

jest.mock("child_process", () => ({ ...jest.requireActual("child_process"), spawn: jest.fn() }))

test("query returns status result", async () => {
  const ctx = {} as Context
  const query = {
    Id: "1",
    Env: { ActiveWindowTitle: "", ActiveWindowPid: 0, ActiveBrowserUrl: "", ActiveWindowIcon: {} as WoxImage },
    RawQuery: "awake",
    Selection: { Type: "text", Text: "", FilePaths: [] },
    Type: "input",
    Search: "",
    TriggerKeyword: "awake",
    Command: "",
    IsGlobalQuery(): boolean {
      return false
    }
  } as Query

  await plugin.init(ctx, {
    PluginDirectory: "",
    API: {
      GetTranslation: async (_: Context, key: string) => key,
      Log: (_: Context, level: "Info" | "Error" | "Debug" | "Warning", message: string) => {
        console.log(level, message)
      },
      OnUnload: async () => {}
    } as unknown as PublicAPI
  })
  const results = (await plugin.query(ctx, query)) as Result[]
  expect(results.map(result => result.Title)).toEqual(["title_idle", "screen_off_title"])
  expect(results[0].Score).toBeGreaterThan(results[1].Score ?? 0)
  expect(results[0].IdentityKey).toBe("status")
  expect(results[0].Restore).toEqual({ Data: { kind: "status" }, Dynamic: true })
  expect(results[1].IdentityKey).toBe("command:screen-off")
  expect(results[1].Restore).toEqual({ Data: { kind: "screen-off" }, Dynamic: false })
  const metadata = JSON.parse(readFileSync(join(__dirname, "../../plugin.json"), "utf8"))
  expect(metadata.Features).toContainEqual({ Name: "ignoreAutoScore" })
  expect(metadata.Features).not.toContainEqual(expect.objectContaining({ Name: "mru" }))
  expect(results[1]?.SubTitle).toBe("screen_off_subtitle")
  const searchResults = (await plugin.query(ctx, { ...query, Search: "screen" })) as Result[]
  expect(searchResults.map(result => result.Title)).toEqual(["screen_off_title"])

  const [stopResult] = (await plugin.query(ctx, { ...query, Command: "off" })) as Result[]
  expect(stopResult.IdentityKey).toBe("command:stop")
  expect(stopResult.Restore).toEqual({ Data: { kind: "stop" }, Dynamic: false })

  const [toggleResult] = (await plugin.query(ctx, { ...query, Command: "toggle" })) as Result[]
  expect(toggleResult.IdentityKey).toBe("command:toggle")
  expect(toggleResult.Restore).toEqual({ Data: { kind: "toggle" }, Dynamic: false })

  const [indefiniteResult] = (await plugin.query(ctx, { ...query, Command: "on" })) as Result[]
  expect(indefiniteResult.IdentityKey).toBe("start:indefinite")
  expect(indefiniteResult.Restore).toEqual({ Data: { kind: "start" }, Dynamic: false })

  const [timedResult] = (await plugin.query(ctx, { ...query, Search: "2h" })) as Result[]
  expect(timedResult.IdentityKey).toBe("start:duration:7200000")
  expect(timedResult.Restore).toEqual({ Data: { kind: "start", durationMs: "7200000" }, Dynamic: false })

  const restoredStatus = await plugin.restoreQueryResult?.(ctx, {
    IdentityKey: "status",
    Data: { kind: "status" },
    Title: "",
    SubTitle: "",
    Icon: results[0].Icon,
    Env: query.Env
  })
  expect(restoredStatus?.Title).toBe("title_idle")
  expect(restoredStatus?.Restore).toEqual({ Data: { kind: "status" }, Dynamic: true })

  const restoredTimed = await plugin.restoreQueryResult?.(ctx, {
    IdentityKey: "start:duration:7200000",
    Data: { kind: "start", durationMs: "7200000" },
    Title: "",
    SubTitle: "",
    Icon: timedResult.Icon,
    Env: query.Env
  })
  expect(restoredTimed?.IdentityKey).toBe("start:duration:7200000")
  expect(restoredTimed?.Restore).toEqual({ Data: { kind: "start", durationMs: "7200000" }, Dynamic: false })

  expect(
    await plugin.restoreQueryResult?.(ctx, {
      IdentityKey: "unknown",
      Data: { kind: "unknown" },
      Title: "",
      SubTitle: "",
      Icon: results[0].Icon,
      Env: query.Env
    })
  ).toBeNull()
})

test.each([
  { durationMs: null, args: ["-i", "-d", "-w", "4321"] },
  { durationMs: 90_000, args: ["-i", "-d", "-t", "90", "-w", "4321"] }
])("macOS keeps the system and display awake for the session ($durationMs)", ({ durationMs, args }) => {
  const plan = buildLaunchPlan("darwin", { durationMs }, 4321, { available: true, backend: "caffeinate", command: "caffeinate" })
  expect(plan.args).toEqual(args)
})

test("windows launch plan inlines powershell parameters", () => {
  const plan = buildLaunchPlan(
    "windows",
    {
      durationMs: 90 * 1000
    },
    4321,
    {
      available: true,
      backend: "powershell",
      command: "powershell.exe"
    }
  )

  expect(plan.command).toBe("powershell.exe")
  expect(plan.args).toHaveLength(6)
  expect(plan.args[4]).toBe("-Command")
  expect(plan.args[5]).toContain("$parentPid = 4321")
  expect(plan.args[5]).toContain("$durationSeconds = 90")
  expect(plan.args[5]).toContain("$ES_CONTINUOUS = [uint32]2147483648")
  expect(plan.args[5]).toContain("$ES_SYSTEM_REQUIRED = [uint32]1")
  expect(plan.args[5]).toContain("$ES_DISPLAY_REQUIRED = [uint32]2")
  expect(plan.args[5]).toContain("$flags = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED -bor $ES_DISPLAY_REQUIRED")
  expect(plan.args[5]).not.toContain("$args[0]")
})

test("linux inhibitor launches a valid shell script", () => {
  const plan = buildLaunchPlan("linux", { durationMs: null }, 99999999, {
    available: true,
    backend: "systemd-inhibit",
    command: "systemd-inhibit"
  })
  expect(plan.args.slice(6, 8)).toEqual(["sh", "-c"])
  const result = childProcess.spawnSync("sh", ["-c", ...plan.args.slice(8)], { timeout: 3000, encoding: "utf8" })
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT" && process.platform === "win32") return
  expect(result.status).toBe(0)
  expect(result.stderr).toBe("")
})

test("screen off uses display-only platform commands", () => {
  const windows = buildScreenOffPlan("windows", {}, { available: true, backend: "powershell", command: "powershell.exe" })
  expect(windows?.command).toBe("powershell.exe")
  expect(windows?.args[3]).toContain("0x0112, [IntPtr]0xf170, [IntPtr]2")
  expect(windows?.args[3]).toContain("SendMessage($window")
  expect(windows?.args[3]).toContain("DestroyWindow($window)")
  expect(windows?.args[3]).not.toContain("0xffff")
  expect(buildScreenOffPlan("darwin", {})).toEqual({ command: "pmset", args: ["displaysleepnow"] })
  expect(buildScreenOffPlan("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" })).toEqual({ command: "xset", args: ["dpms", "force", "off"] })
  expect(buildScreenOffPlan("linux", { XDG_SESSION_TYPE: "wayland", HYPRLAND_INSTANCE_SIGNATURE: "instance" })).toEqual({ command: "omarchy-brightness-display", args: ["off"] })
  expect(buildScreenOffPlan("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "wayland" })).toBeNull()
  expect(buildScreenOffPlan("linux", {})).toBeNull()
})

test("elapsed time rounds down and handles long sessions", () => {
  expect(formatElapsed(1000, 1999)).toBe("00:00:00")
  expect(formatElapsed(1000, 1000 + 27 * 3600 * 1000 + 61000)).toBe("27:01:01")
  expect(formatElapsed(2000, 1000)).toBe("00:00:00")
})

test.each([
  { search: "", remaining: "until_stopped_short" },
  { search: "2h", remaining: "01:59:59" }
])("active session updates elapsed time: $search", async ({ search, remaining }) => {
  jest.useFakeTimers().setSystemTime(100000)
  const child = Object.assign(new EventEmitter(), { killed: false, kill: jest.fn() })
  jest.mocked(childProcess.spawn).mockReturnValue(child as unknown as childProcess.ChildProcess)
  jest.spyOn(awake, "resolveBackend").mockReturnValue({ available: true, backend: "powershell", command: "powershell.exe" })
  jest.spyOn(awake, "buildLaunchPlan").mockReturnValue({ backend: "powershell", command: "powershell.exe", args: [] })
  const updateResult = jest.fn().mockResolvedValue(undefined)
  const initCtx = {} as Context
  const queryCtx = {} as Context
  const actionCtx = {} as Context
  const nextQueryCtx = {} as Context
  const query = { Command: "", Search: search } as Query
  await plugin.init(initCtx, {
    PluginDirectory: "",
    API: {
      GetTranslation: async (_: Context, key: string) => (key === "elapsed_time" ? "AWAKE {duration}" : key),
      Log: async () => {},
      Notify: async () => {},
      GetUpdatableResult: async (ctx: Context) => (ctx === actionCtx || ctx === nextQueryCtx ? {} : null),
      UpdateResult: updateResult,
      OnUnload: async () => {}
    } as unknown as PublicAPI
  })
  try {
    const [result] = (await plugin.query(queryCtx, query)) as Result[]
    await (result.Actions?.[0] as ExecuteResultAction).Action(actionCtx, { ResultId: result.Id } as ActionContext)
    await jest.advanceTimersByTimeAsync(1000)
    expect(updateResult.mock.lastCall?.[0]).toBe(actionCtx)
    expect(updateResult.mock.lastCall?.[1].Tails).toEqual([
      { Type: "text", Text: "AWAKE 00:00:01" },
      { Type: "text", Text: remaining }
    ])
    const [status] = (await plugin.query(nextQueryCtx, { Command: "", Search: "" } as Query)) as Result[]
    await jest.advanceTimersByTimeAsync(1000)
    expect(updateResult.mock.lastCall?.[0]).toBe(nextQueryCtx)
    expect(updateResult.mock.lastCall?.[1].Tails[0].Text).toBe("AWAKE 00:00:02")
    await (status.Actions?.[0] as ExecuteResultAction).Action(nextQueryCtx, { ResultId: status.Id } as ActionContext)
    expect(child.kill).toHaveBeenCalled()
  } finally {
    jest.restoreAllMocks()
    jest.useRealTimers()
  }
})

test("widget controls the current session and rejects stale stop actions", async () => {
  const ctx = {} as Context
  const child = Object.assign(new EventEmitter(), { killed: false, kill: jest.fn() })
  jest.mocked(childProcess.spawn).mockImplementationOnce(() => child as unknown as childProcess.ChildProcess)
  jest.spyOn(awake, "detectPlatform").mockReturnValue("darwin")
  jest.spyOn(awake, "resolveBackend").mockReturnValue({ available: true, backend: "caffeinate", command: "caffeinate" })
  jest.spyOn(awake, "buildLaunchPlan").mockReturnValue({ backend: "caffeinate", command: "caffeinate", args: [] })
  const release = jest.fn().mockResolvedValue({ Success: true })
  const api = {
    OnUnload: jest.fn(),
    Log: jest.fn(),
    GetTranslation: async (_: Context, key: string) => key,
    AcquireKeepAlive: async () => ({ Success: true, LeaseID: "session-lease" }),
    ReleaseKeepAlive: release
  } as unknown as PublicAPI
  await plugin.init(ctx, { API: api, PluginDirectory: "" })
  const request = { WidgetId: "awake-status", InstanceId: "home", Settings: {} }
  const snapshot = async () => (await plugin.getWidgetSnapshots!(ctx, { Reason: "open", Instances: [request] })).Snapshots[0]
  const invoke = (ActionId: string) => plugin.runWidgetAction!(ctx, { ...request, ActionId })
  try {
    expect((await snapshot()).Actions?.[0].Id).toBe("start")
    expect(await invoke("start")).toEqual({ Success: true })
    const active = await snapshot()
    expect(active.Status?.Title).toBe("i18n:title_active")
    expect(await invoke("stop/old")).toEqual({ Success: false })
    expect(await invoke(active.Actions![0].Id)).toEqual({ Success: true })
    expect(release).toHaveBeenCalledWith(ctx, { LeaseID: "session-lease" })
    expect((await snapshot()).Status?.Title).toBe("i18n:title_idle")
  } finally {
    jest.restoreAllMocks()
  }
})
