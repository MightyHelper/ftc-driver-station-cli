# FTC Driver Station for PC

This is a desktop version of the driver station app used for FIRST Tech Challenge to control a robot.
It can be used without installation of any additional software on the robot, as it uses the same protocol as the mobile driver station app does.

![Preview](.gitimages/app-preview.png)

## Developing the app

Prerequisites: you must have [NodeJS](https://nodejs.org/ens) installed

- Clone the repository with `--recurse-submodules`
- Run `npm install` to download project dependencies
- Run `npm run build` to build the app
- Start the app using `npm start`

## CLI

The same Robocol connection can be used without opening the desktop UI. Build
the project first with `npm run build`, then run `npm run cli -- <command>` (or
`ftc-cli <command>` after installing the package).

```text
npm run cli -- list
npm run cli -- init "My TeleOp"
npm run cli -- start "My TeleOp"
npm run cli -- telemetry --json
npm run cli -- telemetry
npm run cli -- telemetry --no-ansi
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
To run the daemon explicitly in the foreground, use `npm run cli -- daemon`.
Use `--robot <address>` to target a specific Robot Controller, otherwise the
usual `192.168.43.1` and `192.168.49.1` discovery addresses are tried. Run
`npm run cli -- --help` for all options.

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

## Keyboard controller

If a hardware gamepad is not available, the app can send a synthetic gamepad from the keyboard.
Use the `K1` or `K2` button in the status bar to assign the keyboard to driver slot 1 or 2.

| Gamepad input | Keyboard input |
| --- | --- |
| Left stick | `W`, `A`, `S`, `D` |
| Right stick | Arrow keys |
| A / B / X / Y | `Space`, `B`, `X`, `Y` |
| Left / right bumper | `Q`, `E` |
| Left / right trigger | `Z`, `C` |
| Start / back | `Enter`, `Backspace` |
| Left / right stick button | `Shift`, `Control` |
| D-pad | `I`, `J`, `K`, `L` |
