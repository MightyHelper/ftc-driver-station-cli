#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { request } from 'node:http';

import RobocolDaemon, {
    DAEMON_HOST,
    DAEMON_PORT,
    type DaemonOptions,
} from './daemon';
import {
    DEFAULT_DISCOVERY_HOSTS,
    ROBOCOL_PORT,
    type RobocolClientOptions,
} from './robocolClient';
import type { UdpTransportStrategy } from './udpTransport';

const SYSTEM_TELEMETRY_TAGS = new Set([
    '$System$None$',
    '$System$Error$',
    '$System$Warning$',
]);

interface CliOptions extends RobocolClientOptions {
    commandTimeoutMs: number;
    json: boolean;
    live: boolean;
    once: boolean;
    noInit: boolean;
    telemetry: boolean;
    transport: UdpTransportStrategy;
    serverPort: number;
}

class CliError extends Error {
    readonly exitCode = 2;
}

function usage() {
    return `Usage:
  ftc-cli list [options]
  ftc-cli init <opmode> [options]
  ftc-cli start <opmode> [options]
  ftc-cli telemetry [options]
  ftc-cli stop [options]
  ftc-cli status [options]
  ftc-cli daemon [options]
  ftc-cli shutdown [options]

Commands:
  list                 List registered opmodes.
  init <opmode>        Initialize an opmode.
  start <opmode>       Initialize, then start an opmode.
  run <opmode>         Start an already initialized opmode.
  telemetry            Print telemetry until Ctrl-C.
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
  --live               Render telemetry in-place using terminal escape codes.
  --once               Exit after the first telemetry packet.
  --json               Emit machine-readable JSON.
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

function parseArgs(args: string[]): { command: string; operands: string[]; options: CliOptions } {
    const options: CliOptions = {
        commandTimeoutMs: 5000,
        json: false,
        live: false,
        once: false,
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
        if (arg === '--live') {
            options.live = true;
            continue;
        }
        if (arg === '--once') {
            options.once = true;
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

    const command = operands.shift() || 'help';
    return { command, operands, options };
}

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

function httpJson(port: number, path: string, method = 'GET', value?: unknown): Promise<any> {
    const body = value === undefined ? undefined : JSON.stringify(value);
    const headers: Record<string, string | number> = {};
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(body);
    }

    return new Promise((resolve, reject) => {
        const httpRequest = request({
            host: DAEMON_HOST,
            port,
            path,
            method,
            headers,
        }, (response) => {
            let responseBody = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => responseBody += chunk);
            response.on('end', () => {
                let parsed: any = {};
                try {
                    if (responseBody) parsed = JSON.parse(responseBody);
                } catch {
                    reject(new Error(`Daemon returned invalid JSON (HTTP ${response.statusCode})`));
                    return;
                }

                if ((response.statusCode || 500) < 200 || (response.statusCode || 500) >= 300) {
                    const error = new Error(parsed?.error || `Daemon returned HTTP ${response.statusCode}`) as Error & {
                        code?: string;
                        statusCode?: number;
                    };
                    error.code = `HTTP_${response.statusCode}`;
                    error.statusCode = response.statusCode;
                    reject(error);
                    return;
                }

                resolve(parsed);
            });
        });

        httpRequest.on('error', reject);
        if (body !== undefined) httpRequest.write(body);
        httpRequest.end();
    });
}

function isConnectionError(error: unknown) {
    const code = (error as { code?: string })?.code;
    return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ENOTFOUND';
}

function daemonArguments(options: CliOptions) {
    const args = ['daemon', '--server-port', String(options.serverPort), '--timeout', String(options.commandTimeoutMs)];

    if (options.robot) args.push('--robot', options.robot);
    if (options.localPort) args.push('--port', String(options.localPort));
    if (options.robotPort) args.push('--robot-port', String(options.robotPort));
    if (options.transport) args.push('--transport', options.transport);
    if (options.powershellPath) args.push('--powershell-path', options.powershellPath);

    return args;
}

function spawnDaemon(options: CliOptions) {
    if (!process.argv[1]) throw new Error('Cannot locate the CLI entry point to start the daemon');

    const child = spawn(process.execPath, [process.argv[1], ...daemonArguments(options)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
    });
    child.unref();
}

async function ensureDaemon(options: CliOptions) {
    try {
        const health = await httpJson(options.serverPort, '/health');
        if (health.error) throw new Error(health.error);
        if (!health.connected) throw new Error('The Robocol daemon is not connected');
        return health;
    } catch (error) {
        if (!isConnectionError(error)) throw error;
    }

    spawnDaemon(options);

    let lastError: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        try {
            const health = await httpJson(options.serverPort, '/health');
            if (health.error) throw new Error(health.error);
            if (health.connected) return health;
            lastError = new Error('The Robocol daemon is not connected');
        } catch (error) {
            lastError = error;
            if (!isConnectionError(error)) throw error;
        }
    }

    throw new Error(`Timed out waiting for the Robocol daemon${lastError ? `: ${errorMessage(lastError)}` : ''}`);
}

function printOpModes(opModes: any[], json: boolean) {
    if (json) {
        console.log(JSON.stringify(opModes));
        return;
    }

    if (!opModes.length) {
        console.log('No opmodes found.');
        return;
    }

    const sorted = [...opModes].sort((a, b) =>
        String(a.group || '').localeCompare(String(b.group || '')) || String(a.name || '').localeCompare(String(b.name || ''))
    );

    for (const opMode of sorted) {
        const flavor = String(opMode.flavor || 'UNKNOWN').padEnd(11);
        const group = opMode.group ? `  [${opMode.group}]` : '';
        console.log(`${flavor} ${opMode.name || '(unnamed)'}${group}`);
    }
}

function stateName(state: number) {
    return ['Unknown', 'Not Started', 'Init', 'Running', 'Stopped', 'Emergency Stop'][state + 1] || String(state);
}

function printTelemetry(packet: any, json: boolean) {
    if (json) {
        console.log(JSON.stringify(packet));
        return;
    }

    const system = SYSTEM_TELEMETRY_TAGS.has(packet.tag);
    console.log(`[${new Date().toISOString()}] ${system ? 'system ' : ''}${packet.tag || 'telemetry'} (robot: ${packet.robotState})`);

    for (const [key, value] of Object.entries(packet.strings || {})) {
        if (!system && key.startsWith('$') && key.endsWith('$')) continue;
        console.log(`  ${key}: ${value}`);
    }
    for (const [key, value] of Object.entries(packet.numbers || {})) {
        console.log(`  ${key}: ${Number(value).toFixed(4)}`);
    }
}

function safeTelemetryValue(value: unknown) {
    return String(value)
        .replace(/\x1b/g, '?')
        .replace(/[\r\n]/g, '\\n');
}

function liveTelemetryLines(packet: any) {
    const system = SYSTEM_TELEMETRY_TAGS.has(packet.tag);
    const lines = [
        `Telemetry | ${new Date().toISOString()}`,
        `Tag: ${safeTelemetryValue(packet.tag || 'telemetry')}  Robot: ${safeTelemetryValue(packet.robotState)}`,
        `Packet timestamp: ${safeTelemetryValue(packet.timestamp)}`,
        '',
    ];

    for (const [key, value] of Object.entries(packet.strings || {})) {
        if (!system && key.startsWith('$') && key.endsWith('$')) continue;
        lines.push(`${safeTelemetryValue(key)}: ${safeTelemetryValue(value)}`);
    }
    for (const [key, value] of Object.entries(packet.numbers || {})) {
        lines.push(`${safeTelemetryValue(key)}: ${Number(value).toFixed(4)}`);
    }

    if (lines.length === 4) lines.push('(no telemetry data)');
    return lines;
}

class LiveTelemetryRenderer {
    private lineCount = 0;

    render(packet: any, json: boolean) {
        const lines = json ? [JSON.stringify(packet)] : liveTelemetryLines(packet);
        const lineCount = Math.max(this.lineCount, lines.length);
        let output = this.lineCount ? `\x1b[${this.lineCount}A` : '';

        for (let i = 0; i < lineCount; i++) {
            output += `\x1b[2K${lines[i] || ''}\n`;
        }

        process.stdout.write(output);
        this.lineCount = lineCount;
    }
}

function streamTelemetry(port: number, options: CliOptions) {
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        let buffer = '';
        let clientRequest: any;
        const renderer = options.live ? new LiveTelemetryRenderer() : undefined;

        const stop = () => finish();
        const cleanup = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
        };
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            clientRequest?.destroy();
            if (error) reject(error);
            else resolve();
        };

        clientRequest = request({
            host: DAEMON_HOST,
            port,
            path: '/telemetry',
            method: 'GET',
            headers: { Accept: 'text/event-stream' },
        }, (response) => {
            if ((response.statusCode || 500) < 200 || (response.statusCode || 500) >= 300) {
                response.resume();
                finish(new Error(`Daemon returned HTTP ${response.statusCode}`));
                return;
            }

            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                buffer += chunk;
                while (true) {
                    const end = buffer.indexOf('\n\n');
                    if (end < 0) break;

                    const event = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    const data = event
                        .split('\n')
                        .filter((line) => line.startsWith('data:'))
                        .map((line) => line.slice(5).trim())
                        .join('\n');
                    if (!data) continue;

                    try {
                        const packet = JSON.parse(data);
                        if (renderer) renderer.render(packet, options.json);
                        else printTelemetry(packet, options.json);
                    } catch (error) {
                        finish(new Error(`Invalid telemetry event: ${errorMessage(error)}`));
                        return;
                    }

                    if (options.once) {
                        finish();
                        return;
                    }
                }
            });
            response.on('end', () => {
                if (!settled) finish(options.once ? undefined : new Error('Telemetry stream closed'));
            });
            response.on('error', (error: Error) => finish(error));
        });

        clientRequest.on('error', (error: Error & { code?: string }) => {
            if (settled && error.code === 'ECONNRESET') return;
            finish(error);
        });
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        clientRequest.end();
    });
}

async function runDaemon(options: CliOptions) {
    const daemonOptions: DaemonOptions = {
        robot: options.robot,
        localPort: options.localPort,
        robotPort: options.robotPort,
        connectTimeoutMs: options.commandTimeoutMs,
        transport: options.transport,
        powershellPath: options.powershellPath,
        httpPort: options.serverPort,
        commandTimeoutMs: options.commandTimeoutMs,
    };
    const daemon = new RobocolDaemon(daemonOptions);

    try {
        const robot = await daemon.start();
        if (!robot) {
            const health = await new Promise<any>((resolve) => {
                const timer = setTimeout(() => resolve({ error: 'connection failed' }), 1000);
                httpJson(options.serverPort, '/health').then((value) => {
                    clearTimeout(timer);
                    resolve(value);
                }).catch(() => {
                    clearTimeout(timer);
                    resolve({ error: 'connection failed' });
                });
            });
            if (options.json) {
                console.log(JSON.stringify({ status: 'error', error: health.error || 'connection failed', port: options.serverPort }));
            } else {
                console.error(`FTC daemon listening on http://${DAEMON_HOST}:${options.serverPort}`);
                console.error(`Connection failed: ${health.error || 'connection failed'}`);
            }
        } else if (options.json) {
            console.log(JSON.stringify({ status: 'running', robot, transport: daemon.client.transportName, port: options.serverPort }));
        } else {
            console.error(`FTC daemon listening on http://${DAEMON_HOST}:${options.serverPort}`);
            console.error(`Connected to ${robot} via ${daemon.client.transportName}`);
        }

        await new Promise<void>((resolve) => {
            const stop = () => {
                process.off('SIGINT', stop);
                process.off('SIGTERM', stop);
                resolve();
            };
            process.once('SIGINT', stop);
            process.once('SIGTERM', stop);
        });
    } finally {
        daemon.close();
    }
}

async function run(args: string[]) {
    const { command, operands, options } = parseArgs(args);

    if (command === 'help') {
        console.log(usage());
        return;
    }

    if (command === 'daemon') {
        if (operands.length) fail('daemon does not take an opmode name');
        await runDaemon(options);
        return;
    }

    if (command === 'status') {
        if (operands.length) fail('status does not take an opmode name');
        console.log(JSON.stringify(await httpJson(options.serverPort, '/health'), null, options.json ? 2 : 0));
        return;
    }

    if (command === 'shutdown') {
        if (operands.length) fail('shutdown does not take an opmode name');
        console.log(JSON.stringify(await httpJson(options.serverPort, '/shutdown', 'POST'), null, options.json ? 2 : 0));
        return;
    }

    await ensureDaemon(options);

    if (command === 'list' || command === 'opmodes' || command === 'list-opmodes') {
        if (operands.length) fail('list does not take an opmode name');
        printOpModes(await httpJson(options.serverPort, '/opmodes'), options.json);
        return;
    }

    if (command === 'telemetry') {
        if (operands.length) fail('telemetry does not take an opmode name');
        await streamTelemetry(options.serverPort, options);
        return;
    }

    if (command === 'init' || command === 'start' || command === 'run') {
        const name = operands.join(' ').trim();
        if (!name) fail(`${command} needs an opmode name`);

        let path = '/opmode/init';
        let body: Record<string, unknown> = { name };
        if (command === 'start') {
            path = '/opmode/start';
            body = { name, noInit: options.noInit };
        } else if (command === 'run') {
            path = '/opmode/run';
        }

        const result = await httpJson(options.serverPort, path, 'POST', body);
        if (options.json) console.log(JSON.stringify(result));
        else console.error(`${command === 'init' ? 'Initialized' : 'Started'} ${name}`);

        if (options.telemetry) await streamTelemetry(options.serverPort, options);
        return;
    }

    if (command === 'stop') {
        if (operands.length) fail('stop does not take an opmode name');
        const result = await httpJson(options.serverPort, '/opmode/stop', 'POST');
        if (options.json) console.log(JSON.stringify(result));
        else console.error('Robot stopped');
        return;
    }

    fail(`unknown command: ${command}`);
}

run(process.argv.slice(2)).catch((error) => {
    if (error instanceof Error && error.message) {
        console.error(`Error: ${error.message}`);
        if (error instanceof CliError) console.error('Run "ftc-cli --help" for usage.');
    }
    process.exitCode = error instanceof CliError ? error.exitCode : 1;
});
