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
      OnMRURestore: async () => {},
      OnUnload: async () => {}
    } as unknown as PublicAPI
  })
  const results = (await plugin.query(ctx, query)) as Result[]
  expect(results.map(result => result.Title)).toEqual(["title_idle", "screen_off_title"])
  expect(results[0].Score).toBeGreaterThan(results[1].Score ?? 0)
  const metadata = JSON.parse(readFileSync(join(__dirname, "../../plugin.json"), "utf8"))
  expect(metadata.Features).toContainEqual({ Name: "ignoreAutoScore" })
  expect(results[1]?.SubTitle).toBe("screen_off_subtitle")
  const searchResults = (await plugin.query(ctx, { ...query, Search: "screen" })) as Result[]
  expect(searchResults.map(result => result.Title)).toEqual(["screen_off_title"])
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
      OnMRURestore: async () => {},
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
