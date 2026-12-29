import type { RobocolClientOptions } from './robocolClient';
import type { UdpTransportStrategy } from './udpTransport';

export interface CliOptions extends RobocolClientOptions {
    commandTimeoutMs: number;
    ansi: boolean;
    json: boolean;
    rawLines: boolean;
    once: boolean;
    suppressIdleTelemetry: boolean;
    hideLineNumbers: boolean;
    noInit: boolean;
    telemetry: boolean;
    transport: UdpTransportStrategy;
    serverPort: number;
}

export interface ParsedArgs {
    command: string;
    operands: string[];
    options: CliOptions;
}

export interface OpMode {
    name?: string;
    group?: string;
    flavor?: string;
    [key: string]: unknown;
}

export interface TelemetryPacket {
    timestamp: string;
    tag: string;
    robotState: string;
    strings: Record<string, string>;
    numbers: Record<string, number>;
}

export interface DaemonHealth {
    connected: boolean;
    robot: string | null;
    transport: string;
    error: string | null;
}

export class CliError extends Error {
    readonly exitCode = 2;
}

export function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}
