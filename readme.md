# FTC Driver Station CLI

This project provides a command-line driver station for FIRST Tech Challenge.
It uses the same Robocol protocol as the mobile Driver Station and requires no
software installation on the robot.

## Developing the CLI

Prerequisites: you must have [NodeJS](https://nodejs.org/ens) installed

- Clone the repository with `--recurse-submodules`
- Run `npm install` to download project dependencies
- Run `npm run build` to build the CLI
- Use `npm run cli -- <command>`

## CLI

Build the project first with `npm run build`, then run
`npm run cli -- <command>` (or `ftc-cli <command>` after installing the
package).

```text
npm run cli -- list
npm run cli -- init "My TeleOp"
npm run cli -- start "My TeleOp"
npm run cli -- telemetry --json
npm run cli -- telemetry
npm run cli -- telemetry --no-ansi
npm run cli -- tui
```

The first normal command starts a small local background daemon. It owns the
single Robocol UDP connection and keeps the heartbeat alive after the command
exits, so one terminal can start an opmode while another reads telemetry:

```text
npm run cli -- start "My TeleOp"
npm run cli -- telemetry --json
npm run cli -- status
npm run cli -- shutdown
```

`start` initializes the selected opmode and then starts it. `init`, `run`, and
`stop` return after their command is acknowledged; `telemetry` stays attached
until Ctrl-C (or use `--once` for one packet). Telemetry uses an in-place ANSI
display by default, keeping the latest user telemetry and system message in
separate panes. It removes the FTC line-prefix markers, interprets simple
colored HTML spans, and renders `h1`–`h4` headings as bold text. Each pane
includes its local timestamp and packet timestamp. Use `--no-ansi` for the
line-oriented output or `--json` for machine-readable output.
Add `--suppress-idle-telemetry` to hide empty packets and the standalone
`Status : Robot is stopped` message; `--once` then waits for a visible packet.
Use `--hide-line-numbers` with `--no-ansi` to show FTC line values without their numbers.
Use `npm run --silent cli -- telemetry --raw-lines > telemetry.csv` to save
NUL-prefixed telemetry line values without packet headers or battery messages.
The values are copied as sent; the robot must provide CSV-formatted rows for CSV output.
To run the daemon explicitly in the foreground, use `npm run cli -- daemon`.
Use `--robot <address>` to target a specific Robot Controller, otherwise the
usual `192.168.43.1` and `192.168.49.1` discovery addresses are tried. Run
`npm run cli -- --help` for all options.

### Interactive terminal UI

Run `npm run cli -- tui` in an interactive terminal for a clickable opmode
selector with live telemetry and system-message panes. Click an opmode to
select it, then click `Init`, `Start`, `Stop`, `Refresh`, or `Quit`. Keyboard
controls are also available: arrow keys or `j`/`k` select, `/` searches, `i`
initializes, `Enter` or `s` starts, Space or `t` stops, `r` refreshes, and `q`
quits. The terminal
must support mouse tracking (Windows Terminal and most modern terminal
emulators do); keyboard controls remain available otherwise. The opmode pane
also includes a grey drag pad for gamepad 1's left stick; release the mouse to
return the stick to neutral.

### WSL2 networking

Robocol uses UDP, so a `netsh interface portproxy` entry does not forward it
(`portproxy` is for TCP). If the CLI is running in WSL2, the default `auto`
transport uses a persistent PowerShell UDP bridge, while the local daemon
provides the single owner for all CLI commands. Use `--transport node` only
when WSL can reach the Robot Controller directly (for example with mirrored
networking).
For mirrored networking, add this to `%UserProfile%\.wslconfig` and run
`wsl --shutdown` before restarting WSL:

```ini
[wsl2]
networkingMode=mirrored
```

Also close any mobile or desktop Driver Station already connected to the Robot
Controller; only one Driver Station can own the Robocol connection.
