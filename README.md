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

`awake` shows the current status and a separate action to turn off the screen. Start an indefinite session from the status result, or specify a duration such as `awake 30m`. Turning off the screen does not start a session; without one, the computer may still sleep according to its power settings.

Turning off the screen is supported on Windows and macOS, on Linux X11 with `xset` and DPMS, and on Omarchy's Hyprland session using `omarchy-brightness-display`. Other Wayland desktops are not currently supported. The action does not start or stop an awake session. On Omarchy, the default Hyprland configuration wakes the displays on keyboard or mouse input.

# Platform backends

- macOS: `caffeinate`
- Windows: PowerShell + `SetThreadExecutionState`
- Linux: `systemd-inhibit`
