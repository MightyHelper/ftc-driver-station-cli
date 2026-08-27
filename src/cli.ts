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
    ansi: boolean;
    json: boolean;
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
  telemetry            Print telemetry until Ctrl-C (live ANSI display by default).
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
        ansi: true,
        json: false,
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
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '?')
        .replace(/[\r\n]/g, '\\n');
}

interface LiveTelemetryEntry {
    packet: any;
    receivedAt: string;
}

type AnsiColor = [number, number, number];

const CSS_COLORS: Record<string, AnsiColor> = {
    black: [0, 0, 0],
    silver: [192, 192, 192],
    gray: [128, 128, 128],
    grey: [128, 128, 128],
    white: [255, 255, 255],
    maroon: [128, 0, 0],
    red: [255, 0, 0],
    purple: [128, 0, 128],
    fuchsia: [255, 0, 255],
    magenta: [255, 0, 255],
    green: [0, 128, 0],
    lime: [0, 255, 0],
    olive: [128, 128, 0],
    yellow: [255, 255, 0],
    navy: [0, 0, 128],
    blue: [0, 0, 255],
    teal: [0, 128, 128],
    aqua: [0, 255, 255],
    cyan: [0, 255, 255],
    orange: [255, 165, 0],
};

function htmlColor(value: string): AnsiColor | undefined {
    const color = value.trim().toLowerCase();
    const named = CSS_COLORS[color];
    if (named) return named;

    const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
    if (hex) {
        const expanded = hex.length === 3 ? hex.split('').map((part) => part + part).join('') : hex;
        return [
            Number.parseInt(expanded.slice(0, 2), 16),
            Number.parseInt(expanded.slice(2, 4), 16),
            Number.parseInt(expanded.slice(4, 6), 16),
        ];
    }

    const rgb = color.match(/^rgba?\(([^)]+)\)$/i)?.[1];
    if (!rgb) return undefined;

    const components = rgb.split(',').slice(0, 3).map((component) => component.trim());
    if (components.length !== 3) return undefined;

    const values = components.map((component) => {
        const percent = component.endsWith('%');
        const number = Number.parseFloat(percent ? component.slice(0, -1) : component);
        if (!Number.isFinite(number)) return undefined;
        return Math.max(0, Math.min(255, percent ? number * 2.55 : number));
    });
    if (values.some((value) => value === undefined)) return undefined;
    return values as AnsiColor;
}

function htmlStyleColor(attributes: string) {
    const style = attributes.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const styleText = style?.[1] || style?.[2] || style?.[3] || '';
    const color = styleText.match(/(?:^|;)\s*color\s*:\s*([^;]+)/i)?.[1];
    return color ? htmlColor(color) : undefined;
}

function htmlEntities(value: string) {
    return value.replace(/&(?:amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (entity, decimal, hexadecimal) => {
        if (decimal) return String.fromCodePoint(Number(decimal));
        if (hexadecimal) return String.fromCodePoint(Number.parseInt(hexadecimal, 16));
        return ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" } as Record<string, string>)[entity.toLowerCase()] || entity;
    });
}

interface AnsiStyle {
    bold: boolean;
    color?: AnsiColor;
}

function ansiStyleCode(style: AnsiStyle) {
    const codes: string[] = [];
    if (style.bold) codes.push('1');
    if (style.color) codes.push(`38;2;${style.color.join(';')}`);
    return codes.length ? `\x1b[${codes.join(';')}m` : '';
}

function htmlToAnsi(value: unknown, baseStyle: AnsiStyle = { bold: false }) {
    const source = String(value).replace(/\x1b/g, '?');
    const tagPattern = /<\/?(span|h[1-4])(?:\s[^>]*)?>/gi;
    const stack: Array<{ tag: string; style: AnsiStyle }> = [{ tag: '', style: { ...baseStyle } }];
    let output = ansiStyleCode(stack[0].style);
    let offset = 0;

    const appendText = (text: string) => {
        output += safeTelemetryValue(htmlEntities(text));
    };

    for (let match = tagPattern.exec(source); match; match = tagPattern.exec(source)) {
        appendText(source.slice(offset, match.index));
        const token = match[0];
        const tag = match[1].toLowerCase();
        const closing = token.startsWith('</');

        if (closing) {
            const index = [...stack].map((entry) => entry.tag).lastIndexOf(tag);
            if (index > 0) {
                stack.splice(index, 1);
                output += '\x1b[0m' + ansiStyleCode(stack[stack.length - 1].style);
            }
        } else {
            const parent = stack[stack.length - 1].style;
            const style: AnsiStyle = {
                bold: parent.bold || tag.startsWith('h'),
                color: tag === 'span' ? htmlStyleColor(token) || parent.color : parent.color,
            };
            stack.push({ tag, style });
            output += '\x1b[0m' + ansiStyleCode(style);
        }

        offset = match.index + token.length;
    }

    appendText(source.slice(offset));
    if (stack.length > 1 || output.includes('\x1b[')) output += '\x1b[0m';
    return output;
}

function ansiTelemetryLine(key: unknown, value: unknown) {
    const keyText = String(key);
    // FTC uses a NUL plus an internal line-number character (U+0180 + index)
    // as an internal key for addLine() entries. It is not display content.
    const linePrefix = /^(?:[\x00\x1b])?[\u0180-\u027f]/;
    if (linePrefix.test(keyText)) return htmlToAnsi(value);

    const renderedValue = htmlToAnsi(value);
    if (!keyText) return renderedValue;
    return `${htmlToAnsi(keyText)}: ${renderedValue}`;
}

function liveTelemetryLines(title: string, entry: LiveTelemetryEntry | undefined, system: boolean) {
    if (!entry) return [`=== ${title} ===`, 'Waiting for a message...'];

    const { packet, receivedAt } = entry;
    const lines = [
        `=== ${title} ===`,
        `Updated: ${receivedAt}`,
        `Tag: ${safeTelemetryValue(packet.tag || 'telemetry')}  Robot: ${safeTelemetryValue(packet.robotState)}`,
        `Packet timestamp: ${safeTelemetryValue(packet.timestamp)}`,
        '',
    ];

    for (const [key, value] of Object.entries(packet.strings || {})) {
        if (!system && key.startsWith('$') && key.endsWith('$')) continue;
        lines.push(ansiTelemetryLine(key, value));
    }
    for (const [key, value] of Object.entries(packet.numbers || {})) {
        lines.push(ansiTelemetryLine(key, Number(value).toFixed(4)));
    }

    if (lines.length === 5) lines.push('(no telemetry data)');
    return lines;
}

class LiveTelemetryRenderer {
    private lineCount = 0;
    private telemetry?: LiveTelemetryEntry;
    private system?: LiveTelemetryEntry;

    render(packet: any, json: boolean) {
        if (json) {
            this.renderLines([JSON.stringify(packet)]);
            return;
        }

        const entry = { packet, receivedAt: new Date().toISOString() };
        if (SYSTEM_TELEMETRY_TAGS.has(packet.tag)) this.system = entry;
        else this.telemetry = entry;

        this.renderLines([
            ...liveTelemetryLines('Telemetry', this.telemetry, false),
            '',
            ...liveTelemetryLines('System messages', this.system, true),
        ]);
    }

    private renderLines(lines: string[]) {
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
        const renderer = options.ansi && !options.json ? new LiveTelemetryRenderer() : undefined;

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
