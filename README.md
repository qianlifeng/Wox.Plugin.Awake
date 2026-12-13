# Awake

Cross-platform Wox plugin to keep your computer awake and block idle sleep.

# Install

```
wpm install Awake
```

# Usage

```
awake
awake 30m
awake on 2h
awake off
```

`awake` shows the current status. Start an indefinite session from the status result, or specify a duration such as `awake 30m`. On macOS and Windows, both modes keep the computer awake and the screen on while idle. On Linux, screen blanking depends on whether the desktop honors the systemd idle inhibitor.

Choose **Turn off screen** to switch off the display at any time. An active session continues to keep the computer awake. With Awake idle, the computer follows its usual sleep settings. This action is available on Windows and macOS, on Linux X11 with `xset` and DPMS, and on Omarchy's Hyprland session using `omarchy-brightness-display`. On Omarchy, the default Hyprland configuration wakes the displays on keyboard or mouse input.

# Platform backends

- macOS: `caffeinate`
- Windows: PowerShell + `SetThreadExecutionState`
- Linux: `systemd-inhibit`

## Homepage widget

**Awake session** shows whether sleep prevention is active and when a timed session ends. Start an indefinite session or stop the current session from the card. Find it in Wox Settings under **UI → Widgets → Manage widgets**.
