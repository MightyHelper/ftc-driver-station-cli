import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import type Telemetry from './librobocol/packets/telemetry';
import Gamepad, { GamepadID } from './librobocol/packets/gamepad';

import RobocolClient, {
    Commands,
    type RobocolClientOptions,
} from './robocolClient';

export const DAEMON_HOST = '127.0.0.1';
export const DAEMON_PORT = 20885;
export const DEFAULT_OP_MODE_NAME = '$Stop$Robot$';
const GAMEPAD_SEND_PERIOD_MS = 20;

export interface DaemonOptions extends RobocolClientOptions {
    httpPort?: number;
    commandTimeoutMs?: number;
}

export function telemetryJson(packet: Telemetry) {
    return {
        timestamp: packet.timestamp.toString(),
        tag: packet.tag,
        robotState: stateName(packet.robotState),
        strings: Object.fromEntries(packet.dataStrings),
        numbers: Object.fromEntries(packet.dataNumbers),
    };
}

function stateName(state: number) {
    return ['Unknown', 'Not Started', 'Init', 'Running', 'Stopped', 'Emergency Stop'][state + 1] || String(state);
}

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

function stickValue(body: unknown, key: 'leftStickX' | 'leftStickY') {
    const candidate = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    const value = candidate[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${key} must be a finite number`);
    }
    return Math.max(-1, Math.min(1, value));
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
    const body = JSON.stringify(value);
    response.statusCode = status;
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Content-Length', Buffer.byteLength(body));
    response.end(body);
}

function readJson(request: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        let body = '';

        request.setEncoding('utf8');
        request.on('data', (chunk: string) => {
            body += chunk;
            if (body.length > 1024 * 1024) reject(new Error('Request body is too large'));
        });
        request.on('error', reject);
        request.on('end', () => {
            if (!body) {
                resolve({});
                return;
            }

            try {
                resolve(JSON.parse(body));
            } catch {
                reject(new Error('Request body must be valid JSON'));
            }
        });
    });
}

function waitFor<T>(client: RobocolClient, event: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const onEvent = (value: T) => {
            clearTimeout(timer);
            client.off(event, onEvent);
            client.off('error', onError);
            resolve(value);
        };
        const onError = (error: Error) => {
            clearTimeout(timer);
            client.off(event, onEvent);
            reject(error);
        };
        const timer = setTimeout(() => {
            client.off(event, onEvent);
            client.off('error', onError);
            reject(new Error(`Timed out waiting for ${event}`));
        }, timeoutMs);

        client.once(event, onEvent);
        client.once('error', onError);
    });
}

export default class RobocolDaemon {
    readonly client: RobocolClient;
    readonly httpPort: number;
    readonly commandTimeoutMs: number;

    private server?: Server;
    private commandQueue = Promise.resolve();
    private telemetrySubscribers = new Set<ServerResponse>();
    private latestTelemetry?: ReturnType<typeof telemetryJson>;
    private lastError?: string;
    private gamepad1 = new Gamepad();
    private gamepadSendActive = false;
    private gamepadDirty = false;
    private gamepadNextSendAt = 0;

    constructor(options: DaemonOptions = {}) {
        this.httpPort = options.httpPort ?? DAEMON_PORT;
        this.commandTimeoutMs = options.commandTimeoutMs ?? 5000;
        this.client = new RobocolClient(options);
        this.gamepad1.user = 1;
        this.gamepad1.id = GamepadID.Synthetic;

        this.client.on('connected', () => {
            this.lastError = undefined;
        });
        this.client.on('error', (error: Error) => {
            this.lastError = error.message;
        });
        this.client.on('telemetry', (packet) => {
            this.latestTelemetry = telemetryJson(packet);
            this.broadcastTelemetry(this.latestTelemetry);
        });
    }

    async start(): Promise<string | undefined> {
        this.server = createServer((request, response) => {
            this.handleRequest(request, response).catch((error) => {
                if (!response.writableEnded) sendJson(response, 500, { error: errorMessage(error) });
            });
        });

        await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(this.httpPort, DAEMON_HOST, resolve);
        });

        try {
            return await this.client.connect();
        } catch (error) {
            this.lastError = errorMessage(error);
            this.client.close();
            return undefined;
        }
    }

    close() {
        this.gamepadDirty = false;
        for (const response of this.telemetrySubscribers) response.end();
        this.telemetrySubscribers.clear();

        try {
            this.server?.close();
        } catch {
            // The HTTP server may not have started after a connection error.
        }
        this.client.close();
    }

    private async handleRequest(request: IncomingMessage, response: ServerResponse) {
        const url = new URL(request.url || '/', `http://${DAEMON_HOST}:${this.httpPort}`);

        if (request.method === 'GET' && url.pathname === '/health') {
            sendJson(response, 200, {
                connected: !!this.client.robotAddress,
                robot: this.client.robotAddress || null,
                transport: this.client.transportName,
                error: this.lastError || null,
            });
            return;
        }

        if (request.method === 'GET' && url.pathname === '/opmodes') {
            const opModes = await this.runExclusive(async () => {
                const result = waitFor<unknown[]>(this.client, 'opmodes', this.commandTimeoutMs);
                await this.client.sendCommand(Commands.RequestOpModeList);
                return result;
            });
            sendJson(response, 200, opModes);
            return;
        }

        if (request.method === 'GET' && url.pathname === '/telemetry') {
            this.openTelemetryStream(response);
            return;
        }

        if (request.method === 'POST' && url.pathname === '/gamepad/1') {
            const body = await readJson(request);
            this.gamepad1.leftStickX = stickValue(body, 'leftStickX');
            this.gamepad1.leftStickY = stickValue(body, 'leftStickY');
            this.queueGamepad();
            sendJson(response, 200, {
                status: 'queued',
                gamepad: 1,
                leftStickX: this.gamepad1.leftStickX,
                leftStickY: this.gamepad1.leftStickY,
            });
            return;
        }

        if (request.method === 'POST' && url.pathname === '/opmode/init') {
            const body = await readJson(request);
            const name = this.opModeName(body);
            const active = await this.init(name);
            sendJson(response, 200, { status: 'initialized', opmode: active });
            return;
        }

        if (request.method === 'POST' && url.pathname === '/opmode/start') {
            const body = await readJson(request);
            const name = this.opModeName(body);
            const initialized = this.noInitRequested(body) ? undefined : await this.init(name);
            const active = await this.run(name);
            sendJson(response, 200, { status: 'started', opmode: active, initialized: initialized || null });
            return;
        }

        if (request.method === 'POST' && url.pathname === '/opmode/run') {
            const body = await readJson(request);
            const active = await this.run(this.opModeName(body));
            sendJson(response, 200, { status: 'started', opmode: active });
            return;
        }

        if (request.method === 'POST' && url.pathname === '/opmode/stop') {
            await this.runExclusive(() => this.client.sendCommand(Commands.InitOpMode, DEFAULT_OP_MODE_NAME));
            sendJson(response, 200, { status: 'stopped' });
            return;
        }

        if (request.method === 'POST' && url.pathname === '/robot/restart') {
            await this.runExclusive(() => this.client.sendCommand(Commands.RestartRobot));
            sendJson(response, 200, { status: 'restart requested' });
            return;
        }

        if (request.method === 'POST' && url.pathname === '/shutdown') {
            sendJson(response, 200, { status: 'shutting down' });
            setImmediate(() => this.close());
            return;
        }

        sendJson(response, 404, { error: 'Not found' });
    }

    private queueGamepad() {
        this.gamepadDirty = true;
        if (this.gamepadSendActive) return;

        this.gamepadSendActive = true;
        void this.flushGamepad();
    }

    private async flushGamepad() {
        try {
            while (this.gamepadDirty && this.client.robotAddress) {
                const waitMs = this.gamepadNextSendAt - Date.now();
                if (waitMs > 0) {
                    await new Promise((resolve) => setTimeout(resolve, waitMs));
                }
                if (!this.gamepadDirty || !this.client.robotAddress) break;

                this.gamepadDirty = false;
                await this.client.sendGamepad(this.gamepad1);
                this.gamepadNextSendAt = Date.now() + GAMEPAD_SEND_PERIOD_MS;
            }
        } catch (error) {
            this.lastError = errorMessage(error);
        } finally {
            this.gamepadSendActive = false;
            if (this.gamepadDirty && this.client.robotAddress) {
                this.gamepadSendActive = true;
                void this.flushGamepad();
            }
        }
    }

    private opModeName(body: unknown) {
        const candidate = body && typeof body === 'object' ? body as { name?: unknown } : {};
        const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
        if (!name) throw new Error('An opmode name is required');
        return name;
    }

    private noInitRequested(body: unknown) {
        const candidate = body && typeof body === 'object' ? body as { noInit?: unknown } : {};
        return candidate.noInit === true;
    }

    private init(name: string) {
        return this.runExclusive(async () => {
            const notification = waitFor<unknown>(this.client, 'init', this.commandTimeoutMs);
            await this.client.sendCommand(Commands.InitOpMode, name);
            return notification;
        });
    }

    private run(name: string) {
        return this.runExclusive(async () => {
            const notification = waitFor<unknown>(this.client, 'run', this.commandTimeoutMs);
            await this.client.sendCommand(Commands.RunOpMode, name);
            return notification;
        });
    }

    private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.commandQueue.then(operation, operation);
        this.commandQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private openTelemetryStream(response: ServerResponse) {
        response.statusCode = 200;
        response.setHeader('Content-Type', 'text/event-stream');
        response.setHeader('Cache-Control', 'no-cache');
        response.setHeader('Connection', 'keep-alive');
        response.write(': connected\n\n');

        this.telemetrySubscribers.add(response);
        if (this.latestTelemetry) this.writeTelemetry(response, this.latestTelemetry);

        response.on('close', () => this.telemetrySubscribers.delete(response));
    }

    private broadcastTelemetry(packet: ReturnType<typeof telemetryJson>) {
        for (const response of this.telemetrySubscribers) {
            if (response.writableEnded || response.destroyed) {
                this.telemetrySubscribers.delete(response);
                continue;
            }
            this.writeTelemetry(response, packet);
        }
    }

    private writeTelemetry(response: ServerResponse, packet: ReturnType<typeof telemetryJson>) {
        response.write(`data: ${JSON.stringify(packet)}\n\n`);
    }
}
