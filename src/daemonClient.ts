import { spawn } from 'node:child_process';
import { Agent, request } from 'node:http';

import { DAEMON_HOST } from './daemon';
import { errorMessage, type CliOptions, type DaemonHealth } from './cliTypes';

export function httpJson<T>(port: number, path: string, method = 'GET', value?: unknown): Promise<T> {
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
            agent: DAEMON_HTTP_AGENT,
        }, (response) => {
            let responseBody = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => responseBody += chunk);
            response.on('end', () => {
                let parsed: Record<string, unknown> = {};
                try {
                    if (responseBody) parsed = JSON.parse(responseBody) as Record<string, unknown>;
                } catch {
                    reject(new Error(`Daemon returned invalid JSON (HTTP ${response.statusCode})`));
                    return;
                }

                const status = response.statusCode || 500;
                if (status < 200 || status >= 300) {
                    const error = new Error(typeof parsed.error === 'string' ? parsed.error : `Daemon returned HTTP ${status}`) as Error & {
                        code?: string;
                        statusCode?: number;
                    };
                    error.code = `HTTP_${status}`;
                    error.statusCode = status;
                    reject(error);
                    return;
                }

                resolve(parsed as T);
            });
        });

        httpRequest.on('error', reject);
        if (body !== undefined) httpRequest.write(body);
        httpRequest.end();
    });
}

const DAEMON_HTTP_AGENT = new Agent({ keepAlive: true, maxSockets: 2 });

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

export async function ensureDaemon(options: CliOptions): Promise<DaemonHealth> {
    try {
        const health = await httpJson<DaemonHealth>(options.serverPort, '/health');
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
            const health = await httpJson<DaemonHealth>(options.serverPort, '/health');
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
