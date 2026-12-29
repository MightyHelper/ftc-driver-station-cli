import { EventEmitter } from 'node:events';

import { deserialize } from './librobocol/serialization';
import type { DeserializeResult } from './librobocol/serialization';
import Command from './librobocol/packets/command';
import Gamepad from './librobocol/packets/gamepad';
import Heartbeat from './librobocol/packets/heartbeat';
import PeerDiscovery, { PeerType } from './librobocol/packets/peerDiscovery';
import Telemetry from './librobocol/packets/telemetry';
import { createUdpTransport, type UdpTransport, type UdpTransportStrategy } from './udpTransport';

export const ROBOCOL_PORT = 20884;
export const DEFAULT_DISCOVERY_HOSTS = ['192.168.43.1', '192.168.49.1'];

export const Commands = {
    InitOpMode: 'CMD_INIT_OP_MODE',
    RunOpMode: 'CMD_RUN_OP_MODE',
    RequestOpModeList: 'CMD_REQUEST_OP_MODE_LIST',
    NotifyOpModeList: 'CMD_NOTIFY_OP_MODE_LIST',
    NotifyInitOpMode: 'CMD_NOTIFY_INIT_OP_MODE',
    NotifyRunOpMode: 'CMD_NOTIFY_RUN_OP_MODE',
    RestartRobot: 'CMD_RESTART_ROBOT',
} as const;

export interface RobocolClientOptions {
    robot?: string;
    discoveryHosts?: string[];
    localPort?: number;
    robotPort?: number;
    connectTimeoutMs?: number;
    retryIntervalMs?: number;
    maxAttempts?: number;
    transport?: UdpTransportStrategy;
    powershellPath?: string;
}

interface PendingCommand {
    command: Command;
    resolve: (packet: Command) => void;
    reject: (error: Error) => void;
    attempts: number;
    retryTimer?: ReturnType<typeof setTimeout>;
    timeoutTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Small Node-side Robocol client with no UI dependencies.
 */
export default class RobocolClient extends EventEmitter {
    readonly options: Required<RobocolClientOptions>;

    private transport: UdpTransport;
    private discoveryTimer?: ReturnType<typeof setInterval>;
    private heartbeatTimer?: ReturnType<typeof setInterval>;
    private connectTimer?: ReturnType<typeof setTimeout>;
    private pending = new Map<string, PendingCommand>();
    private discovery: Uint8Array;
    private seqNum = 0;
    private remote?: string;
    private closed = false;
    private clockOffsetMillis = 0;

    constructor(options: RobocolClientOptions = {}) {
        super();

        this.options = {
            robot: options.robot || '',
            discoveryHosts: options.discoveryHosts?.length ? options.discoveryHosts : DEFAULT_DISCOVERY_HOSTS,
            localPort: options.localPort ?? ROBOCOL_PORT,
            robotPort: options.robotPort ?? ROBOCOL_PORT,
            connectTimeoutMs: options.connectTimeoutMs ?? 5000,
            retryIntervalMs: options.retryIntervalMs ?? 100,
            maxAttempts: options.maxAttempts ?? 10,
            transport: options.transport ?? 'auto',
            powershellPath: options.powershellPath ?? 'powershell.exe',
        };

        this.discovery = new PeerDiscovery().serialize();
        this.transport = createUdpTransport(this.options.transport, this.options.powershellPath);
    }

    get robotAddress() {
        return this.remote;
    }

    get transportName() {
        return this.transport.name;
    }

    async connect(): Promise<string> {
        if (this.remote) return this.remote;

        this.transport.onMessage((datagram) => this.handleMessage(datagram.data, datagram.address));
        this.transport.onError((error) => this.handleTransportError(error));
        await this.transport.bind(this.options.localPort);

        this.closed = false;
        this.discoveryTimer = setInterval(() => this.sendDiscovery(), 200);
        this.sendDiscovery();

        return new Promise<string>((resolve, reject) => {
            const onConnected = (address: string) => {
                clearTimeout(this.connectTimer);
                this.off('connected', onConnected);
                this.off('error', onError);
                resolve(address);
            };
            const onError = (error: Error) => {
                clearTimeout(this.connectTimer);
                this.off('connected', onConnected);
                reject(error);
            };

            this.once('connected', onConnected);
            this.once('error', onError);
            this.connectTimer = setTimeout(() => {
                this.off('connected', onConnected);
                this.off('error', onError);
                reject(new Error(
                    `No Robocol UDP response within ${this.options.connectTimeoutMs} ms; ` +
                    `check --robot and make sure UDP port ${this.options.robotPort} is reachable`
                ));
            }, this.options.connectTimeoutMs);
        });
    }

    close() {
        if (this.closed) return;
        this.closed = true;

        clearInterval(this.discoveryTimer);
        clearInterval(this.heartbeatTimer);
        clearTimeout(this.connectTimer);

        for (const pending of this.pending.values()) {
            clearTimeout(pending.retryTimer);
            clearTimeout(pending.timeoutTimer);
            pending.reject(new Error('Connection closed'));
        }
        this.pending.clear();

        this.transport.close();

        this.remote = undefined;
    }

    sendCommand(name: string, extra: unknown = ''): Promise<Command> {
        if (!this.remote || this.closed) {
            return Promise.reject(new Error('Not connected to a robot'));
        }

        const command = new Command();
        command.timestamp = BigInt(Date.now());
        command.seqNum = ++this.seqNum;
        command.name = name;
        command.extra = extra;

        const key = this.commandKey(command);

        return new Promise<Command>((resolve, reject) => {
            const pending: PendingCommand = { command, resolve, reject, attempts: 0 };
            this.pending.set(key, pending);
            this.transmit(pending);
        });
    }

    sendGamepad(gamepad: Gamepad): Promise<void> {
        if (!this.remote || this.closed) {
            return Promise.reject(new Error('Not connected to a robot'));
        }

        gamepad.seqNum = ++this.seqNum;
        // Heartbeat synchronization makes this synthetic timestamp comparable to the RC clock.
        gamepad.timestamp = BigInt(Date.now() + this.clockOffsetMillis);

        return this.transport.send(gamepad.serialize(), this.options.robotPort, this.remote).catch((error) => {
            this.handleTransportError(error);
            throw error;
        });
    }

    private transmit(pending: PendingCommand) {
        if (this.closed || !this.remote) return;

        pending.attempts++;
        this.sendPacket(pending.command.serialize());

        if (pending.attempts >= this.options.maxAttempts) {
            pending.timeoutTimer = setTimeout(() => {
                if (!this.pending.delete(this.commandKey(pending.command))) return;
                pending.reject(new Error(`No acknowledgement for ${pending.command.name}`));
            }, this.options.retryIntervalMs);
            return;
        }

        pending.retryTimer = setTimeout(() => this.transmit(pending), this.options.retryIntervalMs);
    }

    private sendDiscovery() {
        if (this.closed || this.remote || !this.transport) return;

        const hosts = this.options.robot ? [this.options.robot] : this.options.discoveryHosts;
        for (const host of hosts) this.sendPacket(this.discovery, host);
    }

    private sendHeartbeat() {
        if (this.closed || !this.remote) return;

        const heartbeat = new Heartbeat();
        heartbeat.seqNum = ++this.seqNum;
        heartbeat.timestamp = BigInt(Date.now()) * 1000000n;
        heartbeat.t0 = BigInt(Date.now());
        heartbeat.timezoneId = 'GMT';

        this.sendPacket(heartbeat.serialize());
    }

    private sendPacket(packet: Uint8Array, destination = this.remote) {
        if (!this.transport || !destination || this.closed) return;
        this.transport.send(packet, this.options.robotPort, destination).catch((error) => this.handleTransportError(error));
    }

    private handleMessage(raw: Uint8Array, from: string) {
        let packet: DeserializeResult;

        try {
            packet = deserialize(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
        } catch (error) {
            this.emit('warning', new Error(`Ignoring malformed packet from ${from}: ${error instanceof Error ? error.message : error}`));
            return;
        }

        if (!packet) return;

        if (packet instanceof PeerDiscovery) {
            if (this.options.robot && from !== this.options.robot) return;

            if (packet.peerType === PeerType.NotConnectedDueToPreexistingConnection) {
                this.emit('error', new Error(
                    `Robot at ${from} already has another Driver Station connected; disconnect it and try again`
                ));
                return;
            }

            if (packet.peerType !== PeerType.Peer) return;

            if (!this.remote) {
                this.remote = from;
                clearInterval(this.discoveryTimer);
                this.startHeartbeat();
                this.emit('connected', from);
            }
        }

        if (this.remote !== from) return;

        if (packet instanceof Command) this.handleCommand(packet);
        else if (packet instanceof Heartbeat) {
            this.updateClockOffset(packet, Date.now());
            this.emit('heartbeat', packet);
        }
        else if (packet instanceof Telemetry) this.emit('telemetry', packet);
    }

    private updateClockOffset(heartbeat: Heartbeat, receivedAtMillis: number) {
        const t0 = Number(heartbeat.t0);
        const t1 = Number(heartbeat.t1);
        const t2 = Number(heartbeat.t2);
        if (![t0, t1, t2].every(Number.isFinite) || t0 <= 0 || t1 <= 0 || t2 <= 0) return;

        const roundTripMillis = (receivedAtMillis - t0) - (t2 - t1);
        if (roundTripMillis < 0 || roundTripMillis > 5_000) return;

        // NTP estimate: RC clock - DS clock, using DS send/receive and RC receive/send times.
        this.clockOffsetMillis = Math.round(((t1 - t0) + (t2 - receivedAtMillis)) / 2);
    }

    private handleCommand(packet: Command) {
        if (packet.acknowledged) {
            const pending = [...this.pending.values()].find((entry) =>
                entry.command.name === packet.name && entry.command.timestamp === packet.timestamp
            );

            if (pending) {
                clearTimeout(pending.retryTimer);
                clearTimeout(pending.timeoutTimer);
                this.pending.delete(this.commandKey(pending.command));
                pending.resolve(packet);
            }

            return;
        }

        const ack = new Command();
        ack.timestamp = packet.timestamp;
        ack.seqNum = packet.seqNum;
        ack.name = packet.name;
        ack.extra = '';
        ack.acknowledged = true;
        this.sendPacket(ack.serialize());

        switch (packet.name) {
            case Commands.NotifyOpModeList:
                this.emit('opmodes', Array.isArray(packet.extra) ? packet.extra : []);
                break;
            case Commands.NotifyInitOpMode:
                this.emit('init', packet.extra);
                break;
            case Commands.NotifyRunOpMode:
                this.emit('run', packet.extra);
                break;
        }
    }

    private startHeartbeat() {
        clearInterval(this.heartbeatTimer);
        this.sendHeartbeat();
        this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), 200);
    }

    private handleTransportError(error: Error) {
        if (!this.closed && this.listenerCount('error')) this.emit('error', error);
    }

    private commandKey(command: Command) {
        return `${command.name}:${command.timestamp.toString()}:${command.seqNum}`;
    }
}
