import {
    DEFAULT_DISCOVERY_HOSTS,
    ROBOCOL_PORT,
} from './robocolClient';
import { DAEMON_PORT } from './daemon';
import { CliError, type CliOptions, type ParsedArgs } from './cliTypes';

export function usage() {
    return `Usage:
  ftc-cli list [options]
  ftc-cli init <opmode> [options]
  ftc-cli start <opmode> [options]
  ftc-cli telemetry [options]
  ftc-cli tui [options]
  ftc-cli stop [options]
  ftc-cli status [options]
  ftc-cli daemon [options]
  ftc-cli shutdown [options]

Commands:
  list                 List registered opmodes.
  init <opmode>        Initialize an opmode.
  start <opmode>       Initialize, then start an opmode.
  run <opmode>         Start an already initialized opmode.
  telemetry            Print telemetry until Ctrl-C (live ANSI display by default).
  tui                  Interactive terminal UI with mouse and keyboard controls.
  stop                 Return the robot to the stopped/idle opmode.
  status               Show the background daemon and connection status.
  daemon               Run the background daemon in the foreground.
  shutdown             Stop the background daemon.

The first normal command starts a local daemon automatically. The daemon owns
the single Robocol UDP connection, so list/start and telemetry can run from
separate terminals without opening a second UDP socket.

Options:
  --robot <address>    Robot Controller address (default: discover at ${DEFAULT_DISCOVERY_HOSTS.join(' or ')}).
  --port <number>      Local UDP port (default: ${ROBOCOL_PORT}).
  --robot-port <num>   Robot UDP port (default: ${ROBOCOL_PORT}).
  --server-port <num>  Local daemon HTTP port (default: ${DAEMON_PORT}).
  --timeout <ms>       Connection/command timeout (default: 5000).
  --transport <name>   UDP transport: auto, node, or powershell (default: auto).
  --powershell-path <p> PowerShell executable (default: powershell.exe).
  --ansi               Render telemetry in-place using terminal escape codes (default).
  --no-ansi            Use the line-oriented telemetry output.
  --live               Alias for --ansi.
  --once               Exit after the first telemetry packet.
  --suppress-idle-telemetry  Hide empty telemetry and the stopped status.
  --hide-line-numbers  Hide FTC line numbers in line-oriented output.
  --json               Emit machine-readable JSON.
  --raw-lines          Output NUL-prefixed telemetry line values only.
  --no-init            With start, send only CMD_RUN_OP_MODE.
  --telemetry          With init/start, also follow telemetry.
  -h, --help           Show this help.

Examples:
  ftc-cli list
  ftc-cli start "My TeleOp"
  ftc-cli telemetry --json
  ftc-cli status
  ftc-cli shutdown
`;
}

function fail(message: string): never {
    throw new CliError(message);
}

function parseInteger(value: string, option: string, max = Number.MAX_SAFE_INTEGER) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
        fail(`${option} must be a positive integer`);
    }
    return parsed;
}

export function parseArgs(args: string[]): ParsedArgs {
    const options: CliOptions = {
        commandTimeoutMs: 5000,
        ansi: true,
        json: false,
        rawLines: false,
        once: false,
        suppressIdleTelemetry: false,
        hideLineNumbers: false,
        noInit: false,
        telemetry: false,
        transport: 'auto',
        serverPort: DAEMON_PORT,
    };
    const operands: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg === '-h' || arg === '--help') {
            console.log(usage());
            process.exit(0);
        }

        if (arg === '--json') {
            options.json = true;
            continue;
        }
        if (arg === '--raw-lines') {
            options.rawLines = true;
            continue;
        }
        if (arg === '--ansi' || arg === '--live') {
            options.ansi = true;
            continue;
        }
        if (arg === '--no-ansi') {
            options.ansi = false;
            continue;
        }
        if (arg === '--once') {
            options.once = true;
            continue;
        }
        if (arg === '--suppress-idle-telemetry') {
            options.suppressIdleTelemetry = true;
            continue;
        }
        if (arg === '--hide-line-numbers') {
            options.hideLineNumbers = true;
            continue;
        }
        if (arg === '--no-init') {
            options.noInit = true;
            continue;
        }
        if (arg === '--telemetry') {
            options.telemetry = true;
            continue;
        }

        const next = () => {
            if (i + 1 >= args.length) fail(`${arg} needs a value`);
            return args[++i];
        };

        if (arg === '--robot') {
            options.robot = next();
            continue;
        }
        if (arg === '--port') {
            options.localPort = parseInteger(next(), '--port', 65535);
            continue;
        }
        if (arg === '--robot-port') {
            options.robotPort = parseInteger(next(), '--robot-port', 65535);
            continue;
        }
        if (arg === '--server-port') {
            options.serverPort = parseInteger(next(), '--server-port', 65535);
            continue;
        }
        if (arg === '--timeout') {
            options.commandTimeoutMs = parseInteger(next(), '--timeout');
            options.connectTimeoutMs = options.commandTimeoutMs;
            continue;
        }
        if (arg === '--transport') {
            const transport = next();
            if (transport !== 'auto' && transport !== 'node' && transport !== 'powershell') {
                fail('--transport must be auto, node, or powershell');
            }
            options.transport = transport;
            continue;
        }
        if (arg === '--powershell-path') {
            options.powershellPath = next();
            continue;
        }
        if (arg.startsWith('-')) fail(`unknown option: ${arg}`);

        operands.push(arg);
    }

    if (options.rawLines && options.json) fail('--raw-lines and --json cannot be used together');
    const command = operands.shift() || 'help';
    return { command, operands, options };
}
