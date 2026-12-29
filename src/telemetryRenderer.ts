import { request, type ClientRequest } from 'node:http';

import { DAEMON_HOST } from './daemon';
import { errorMessage, type CliOptions, type TelemetryPacket } from './cliTypes';

export const SYSTEM_TELEMETRY_TAGS = new Set([
    '$System$None$',
    '$System$Error$',
    '$System$Warning$',
]);

const lineKey = /^[\x00\x1b]?([\u0180-\uffff])$/;

export function rawTelemetryLines(packet: TelemetryPacket) {
    if (packet.tag) return [];
    return Object.entries(packet.strings || {})
        .filter(([key]) => key.startsWith('\x00') && lineKey.test(key))
        .map(([, value]) => value);
}

export function isIdleTelemetry(packet: TelemetryPacket) {
    const strings = Object.entries(packet.strings || {});
    if (Object.keys(packet.numbers || {}).length) return false;
    if (packet.tag === '$System$None$') {
        return strings.every(([key, value]) => key === '$System$None$' && value === '');
    }
    if (packet.tag && packet.tag !== 'telemetry') return false;
    const visible = strings.filter(([key]) => !(key.startsWith('$') && key.endsWith('$')));
    return visible.length === 0 || (visible.length === 1 && lineKey.test(visible[0][0]) && visible[0][1] === 'Status : Robot is stopped');
}

export function printTelemetry(packet: TelemetryPacket, json: boolean, hideLineNumbers = false) {
    if (json) {
        console.log(JSON.stringify(packet));
        return;
    }

    const system = SYSTEM_TELEMETRY_TAGS.has(packet.tag);
    console.log(`[${new Date().toISOString()}] ${system ? 'system ' : ''}${packet.tag || 'telemetry'} (robot: ${packet.robotState})`);

    for (const [key, value] of Object.entries(packet.strings || {})) {
        if (!system && key.startsWith('$') && key.endsWith('$')) continue;
        const line = key.match(lineKey);
        console.log(line && hideLineNumbers ? `  ${value}` : `  ${line ? line[1].codePointAt(0)! - 0x180 : key}: ${value}`);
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

function ansiTelemetryLine(key: string, value: string | number) {
    const keyText = String(key);
    // FTC uses a NUL plus an internal line-number character (U+0180 + index)
    // as an internal key for addLine() entries. It is not display content.
    if (lineKey.test(keyText)) return htmlToAnsi(value);

    const renderedValue = htmlToAnsi(value);
    if (!keyText) return renderedValue;
    return `${htmlToAnsi(keyText)}: ${renderedValue}`;
}

export function formatTelemetryLines(packet: TelemetryPacket, system = false, receivedAt?: string) {
    const lines = [
        ...(receivedAt ? [`Updated: ${receivedAt}`] : []),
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

    if (lines.length === (receivedAt ? 4 : 3)) lines.push('(no telemetry data)');
    return lines;
}

interface LiveTelemetryEntry {
    packet: TelemetryPacket;
    receivedAt: string;
}

function liveTelemetryLines(title: string, entry: LiveTelemetryEntry | undefined, system: boolean) {
    if (!entry) return [`=== ${title} ===`, 'Waiting for a message...'];

    const { packet, receivedAt } = entry;
    return [
        `=== ${title} ===`,
        ...formatTelemetryLines(packet, system, receivedAt),
    ];
}

export class LiveTelemetryRenderer {
    private lineCount = 0;
    private telemetry?: LiveTelemetryEntry;
    private system?: LiveTelemetryEntry;

    render(packet: TelemetryPacket) {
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

export interface TelemetrySubscription {
    close(): void;
}

export function subscribeTelemetry(
    port: number,
    onPacket: (packet: TelemetryPacket) => void,
    onError: (error: Error) => void,
): TelemetrySubscription {
    let closed = false;
    let buffer = '';
    let clientRequest: ClientRequest | undefined;

    const fail = (error: Error) => {
        if (!closed) onError(error);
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
            fail(new Error(`Daemon returned HTTP ${response.statusCode}`));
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
                    onPacket(JSON.parse(data) as TelemetryPacket);
                    if (closed) return;
                } catch (error) {
                    fail(new Error(`Invalid telemetry event: ${errorMessage(error)}`));
                    return;
                }
            }
        });
        response.on('end', () => fail(new Error('Telemetry stream closed')));
        response.on('error', fail);
    });

    clientRequest.on('error', (error: Error) => {
        if (closed && (error as Error & { code?: string }).code === 'ECONNRESET') return;
        fail(error);
    });
    clientRequest.end();

    return {
        close() {
            if (closed) return;
            closed = true;
            clientRequest?.destroy();
        },
    };
}

export function streamTelemetry(port: number, options: CliOptions) {
    return new Promise<void>((resolve, reject) => {
        let settled = false;
        const renderer = options.ansi && !options.json && !options.rawLines ? new LiveTelemetryRenderer() : undefined;
        let subscription: TelemetrySubscription | undefined;

        const stop = () => finish();
        const cleanup = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
        };
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            subscription?.close();
            if (error) reject(error);
            else resolve();
        };

        subscription = subscribeTelemetry(port, (packet) => {
            if (options.suppressIdleTelemetry && isIdleTelemetry(packet)) return;
            if (options.rawLines) {
                const lines = rawTelemetryLines(packet);
                if (!lines.length) return;
                for (const line of lines) console.log(line);
            } else if (renderer) renderer.render(packet);
            else printTelemetry(packet, options.json, options.hideLineNumbers);

            if (options.once) finish();
        }, finish);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
    });
}
