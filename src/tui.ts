import {
    ensureDaemon,
    httpJson,
} from './daemonClient';
import {
    errorMessage,
    type CliOptions,
    type DaemonHealth,
    type OpMode,
    type TelemetryPacket,
} from './cliTypes';
import {
    formatTelemetryLines,
    subscribeTelemetry,
    SYSTEM_TELEMETRY_TAGS,
    type TelemetrySubscription,
} from './telemetryRenderer';
import { sortOpModes } from './opmodeOutput';

const RESET = '\x1b[0m';
const COLOR_RESET = '\x1b[39m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const SELECTED = '\x1b[7m';
const AUTONOMOUS_COLOR = '\x1b[36m';
const TELEOP_COLOR = '\x1b[32m';
const SYSTEM_COLOR = '\x1b[33m';
const GAMEPAD_GREY = '\x1b[100m';
const GAMEPAD_KNOB = '\x1b[97m\x1b[47m';

interface TuiEntry {
    packet: TelemetryPacket;
    receivedAt: string;
}

interface HitTarget {
    x: number;
    y: number;
    width: number;
    action: () => void;
}

interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

type TuiAction = 'init' | 'start' | 'stop' | 'refresh' | 'restart';

function stripAnsi(value: string) {
    return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function visibleLength(value: string) {
    return stripAnsi(value).length;
}

function clipAnsi(value: string, width: number) {
    if (width <= 0) return '';
    if (visibleLength(value) <= width) return value;

    let output = '';
    let visible = 0;
    let offset = 0;
    const ansiPattern = /\x1b\[[0-?]*[ -/]*[@-~]/g;

    for (let match = ansiPattern.exec(value); match && visible < width; match = ansiPattern.exec(value)) {
        const text = value.slice(offset, match.index);
        const remaining = width - visible;
        output += text.slice(0, remaining);
        visible += Math.min(text.length, remaining);
        output += match[0];
        offset = match.index + match[0].length;
    }

    if (visible < width) output += value.slice(offset, offset + width - visible);
    return `${output}${RESET}`;
}

function padAnsi(value: string, width: number) {
    const clipped = clipAnsi(value, width);
    return clipped + ' '.repeat(Math.max(0, width - visibleLength(clipped)));
}

function opModeLabel(opMode: OpMode) {
    const flavor = String(opMode.flavor || '').toUpperCase();
    const flavorLabel = flavor === 'AUTONOMOUS'
        ? `${AUTONOMOUS_COLOR}A${COLOR_RESET}`
        : flavor === 'TELEOP'
            ? `${TELEOP_COLOR}T${COLOR_RESET}`
            : flavor === 'SYSTEM'
                ? `${SYSTEM_COLOR}S${COLOR_RESET}`
                : '?';
    const name = String(opMode.name || '(unnamed)');
    const group = opMode.group ? `[${opMode.group}] ` : '';
    return `${flavorLabel} ${group}${name}`;
}

function paneLines(title: string, entry: TuiEntry | undefined, system: boolean) {
    if (!entry) return [`${BOLD}${title}${RESET}`, `${DIM}Waiting for a message...${RESET}`];
    return [
        `${BOLD}${title}${RESET}`,
        ...formatTelemetryLines(entry.packet, system, entry.receivedAt),
    ];
}

function gamepadSquareLine(width: number, knobX: number, row: number, knobY: number) {
    let line = '';
    for (let column = 0; column < width; column++) {
        line += column === knobX && row === knobY
            ? `${GAMEPAD_KNOB}●${RESET}`
            : `${GAMEPAD_GREY} ${RESET}`;
    }
    return line;
}

function leftPanelLayout(availableRows: number) {
    const requestedGamepadRows = Math.min(9, Math.max(5, Math.ceil(availableRows * 0.35)));
    const gamepadRows = Math.max(0, Math.min(requestedGamepadRows, availableRows - 2));
    const dividerRows = gamepadRows ? 1 : 0;
    return {
        gamepadRows,
        opModeRows: Math.max(1, availableRows - gamepadRows - dividerRows),
    };
}

export class DriverStationTui {
    private readonly port: number;
    private readonly health: DaemonHealth;
    private readonly noInit: boolean;
    private allOpModes: OpMode[];
    private opModes: OpMode[];
    private selected = 0;
    private firstVisible = 0;
    private telemetry?: TuiEntry;
    private system?: TuiEntry;
    private status = 'Ready';
    private busy = false;
    private closed = false;
    private searching = false;
    private search = '';
    private inputBuffer = '';
    private hitTargets: HitTarget[] = [];
    private gamepadBounds?: Rect;
    private draggingGamepad = false;
    private gamepadX = 0;
    private gamepadY = 0;
    private pendingGamepad?: { x: number; y: number };
    private gamepadRequest?: Promise<void>;
    private telemetrySubscription?: TelemetrySubscription;
    private resolve?: () => void;
    private readonly onInput = (data: string) => this.handleInput(data);
    private readonly onResize = () => this.render();
    private readonly onInterrupt = () => this.quit();

    constructor(port: number, opModes: OpMode[], health: DaemonHealth, noInit = false) {
        this.port = port;
        this.allOpModes = sortOpModes(opModes);
        this.opModes = [...this.allOpModes];
        this.health = health;
        this.noInit = noInit;
        const firstUserOpMode = opModes.findIndex((opMode) => opMode.flavor !== 'SYSTEM');
        if (firstUserOpMode >= 0) this.selected = firstUserOpMode;
        this.keepSelectionVisible();
    }

    async run() {
        if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stdin.setRawMode) {
            throw new Error('The TUI requires an interactive terminal');
        }

        this.enterTerminal();
        try {
            this.telemetrySubscription = subscribeTelemetry(
                this.port,
                (packet) => this.receiveTelemetry(packet),
                (error) => {
                    this.status = `Telemetry: ${error.message}`;
                    this.render();
                },
            );
            this.render();

            await new Promise<void>((resolve) => {
                this.resolve = resolve;
            });
        } finally {
            this.telemetrySubscription?.close();
            this.leaveTerminal();
        }
    }

    private enterTerminal() {
        process.stdin.setRawMode(true);
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', this.onInput);
        process.stdout.on('resize', this.onResize);
        process.once('SIGINT', this.onInterrupt);
        process.once('SIGTERM', this.onInterrupt);
        process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[2J\x1b[H');
    }

    private leaveTerminal() {
        this.closed = true;
        process.stdin.off('data', this.onInput);
        process.stdout.off('resize', this.onResize);
        process.off('SIGINT', this.onInterrupt);
        process.off('SIGTERM', this.onInterrupt);
        process.stdin.setRawMode?.(false);
        process.stdin.pause();
        process.stdout.write(`${RESET}\x1b[?1002l\x1b[?1006l\x1b[?25h\x1b[?1049l`);
    }

    private receiveTelemetry(packet: TelemetryPacket) {
        const entry = { packet, receivedAt: new Date().toISOString() };
        if (SYSTEM_TELEMETRY_TAGS.has(packet.tag)) this.system = entry;
        else this.telemetry = entry;
        this.render();
    }

    private selectedOpMode() {
        return this.opModes[this.selected];
    }

    private moveSelection(delta: number) {
        if (!this.opModes.length) return;
        this.selected = Math.max(0, Math.min(this.opModes.length - 1, this.selected + delta));
        this.keepSelectionVisible();
        this.render();
    }

    private applySearch() {
        const query = this.search.trim().toLocaleLowerCase();
        this.opModes = query
            ? this.allOpModes.filter((opMode) => [opMode.flavor, opMode.group, opMode.name]
                .some((value) => String(value || '').toLocaleLowerCase().includes(query)))
            : [...this.allOpModes];
        this.selected = 0;
        this.firstVisible = 0;
        this.keepSelectionVisible();
    }

    private handleSearchInput() {
        if (this.inputBuffer.startsWith('\x1b[')) {
            const end = this.inputBuffer.search(/[A-Za-z~]/);
            if (end < 0) return false;
            this.inputBuffer = this.inputBuffer.slice(end + 1);
            return true;
        }
        if (this.inputBuffer.startsWith('\x1b')) {
            this.inputBuffer = this.inputBuffer.slice(1);
            this.searching = false;
            this.search = '';
            this.applySearch();
            this.render();
            return true;
        }

        const character = this.inputBuffer[0];
        this.inputBuffer = this.inputBuffer.slice(1);
        if (character === '\r' || character === '\n') {
            this.searching = false;
        } else if (character === '\u0008' || character === '\u007f') {
            this.search = this.search.slice(0, -1);
            this.applySearch();
        } else if (character >= ' ' && character !== '\u007f') {
            this.search += character;
            this.applySearch();
        }
        this.render();
        return true;
    }

    private keepSelectionVisible() {
        const height = process.stdout.rows || 24;
        const footerTop = Math.max(7, height - 2);
        const { opModeRows } = leftPanelLayout(Math.max(1, footerTop - 4));
        if (this.selected < this.firstVisible) this.firstVisible = this.selected;
        if (this.selected >= this.firstVisible + opModeRows) {
            this.firstVisible = this.selected - opModeRows + 1;
        }
    }

    private handleInput(data: string) {
        this.inputBuffer += data;

        while (this.inputBuffer) {
            if (this.searching) {
                if (!this.handleSearchInput()) return;
                continue;
            }

            const mouse = this.inputBuffer.match(/^\x1b\[<(\d+);(\d+);(\d+)([mM])/);
            if (mouse) {
                this.inputBuffer = this.inputBuffer.slice(mouse[0].length);
                this.handleMouse(Number(mouse[1]), Number(mouse[2]), Number(mouse[3]), mouse[4] === 'M');
                continue;
            }
            if (this.inputBuffer.startsWith('\x1b[<')) return;

            const key = [
                ['\x1b[A', 'up'],
                ['\x1b[B', 'down'],
                ['\x1b[D', 'left'],
                ['\x1b[C', 'right'],
                ['\x1b[H', 'home'],
                ['\x1b[F', 'end'],
            ].find(([sequence]) => this.inputBuffer.startsWith(sequence));
            if (key) {
                this.inputBuffer = this.inputBuffer.slice(key[0].length);
                if (key[1] === 'up') this.moveSelection(-1);
                else if (key[1] === 'down') this.moveSelection(1);
                else if (key[1] === 'home') {
                    this.selected = 0;
                    this.firstVisible = 0;
                    this.render();
                } else if (key[1] === 'end') {
                    this.selected = Math.max(0, this.opModes.length - 1);
                    this.keepSelectionVisible();
                    this.render();
                }
                continue;
            }
            if (this.inputBuffer.startsWith('\x1b')) {
                if (this.inputBuffer.length === 1) return;
                this.inputBuffer = this.inputBuffer.slice(1);
                continue;
            }

            const character = this.inputBuffer[0];
            this.inputBuffer = this.inputBuffer.slice(1);
            if (character === '\u0003' || character.toLowerCase() === 'q') this.quit();
            else if (character === 'i') void this.perform('init');
            else if (character === 's' || character === '\r' || character === '\n') void this.perform('start');
            else if (character === 't' || character === ' ') void this.perform('stop');
            else if (character === 'r') void this.perform('refresh');
            else if (character.toLowerCase() === 'x') void this.perform('restart');
            else if (character === 'j') this.moveSelection(1);
            else if (character === 'k') this.moveSelection(-1);
            else if (character === '/') {
                this.searching = true;
                this.search = '';
                this.render();
            }
        }
    }

    private queueGamepad(x: number, y: number) {
        const next = {
            x: Math.max(-1, Math.min(1, x)),
            y: Math.max(-1, Math.min(1, y)),
        };
        if (next.x === this.gamepadX && next.y === this.gamepadY && !this.pendingGamepad) return;

        this.gamepadX = next.x;
        this.gamepadY = next.y;
        this.pendingGamepad = next;
        if (!this.gamepadRequest) this.gamepadRequest = this.flushGamepad();
        this.render();
    }

    private setGamepadFromMouse(x: number, y: number) {
        const bounds = this.gamepadBounds;
        if (!bounds) return;

        const clampedX = Math.max(bounds.x, Math.min(bounds.x + bounds.width - 1, x));
        const clampedY = Math.max(bounds.y, Math.min(bounds.y + bounds.height - 1, y));
        const normalizedX = (clampedX - bounds.x) / Math.max(1, bounds.width - 1) * 2 - 1;
        const normalizedY = (clampedY - bounds.y) / Math.max(1, bounds.height - 1) * 2 - 1;
        this.queueGamepad(Math.round(normalizedX * 100) / 100, Math.round(normalizedY * 100) / 100);
    }

    private async flushGamepad() {
        while (this.pendingGamepad) {
            const next = this.pendingGamepad;
            this.pendingGamepad = undefined;

            try {
                await httpJson<Record<string, unknown>>(this.port, '/gamepad/1', 'POST', {
                    leftStickX: next.x,
                    leftStickY: next.y,
                });
            } catch (error) {
                this.status = `Gamepad: ${errorMessage(error)}`;
                if (!this.closed) this.render();
            }
        }
        this.gamepadRequest = undefined;
    }

    private handleMouse(button: number, x: number, y: number, pressed: boolean) {
        if (button === 64 && pressed) {
            this.moveSelection(-1);
            return;
        }
        if (button === 65 && pressed) {
            this.moveSelection(1);
            return;
        }

        const isMotion = (button & 32) !== 0;
        const baseButton = button & 3;
        if (this.draggingGamepad) {
            if (!pressed && baseButton === 0) {
                this.draggingGamepad = false;
                this.queueGamepad(0, 0);
                return;
            }
            if (isMotion || pressed && baseButton === 0) {
                this.setGamepadFromMouse(x, y);
                return;
            }
        }

        if (!pressed || baseButton !== 0) return;

        if (this.gamepadBounds && x >= this.gamepadBounds.x && x < this.gamepadBounds.x + this.gamepadBounds.width &&
            y >= this.gamepadBounds.y && y < this.gamepadBounds.y + this.gamepadBounds.height) {
            this.draggingGamepad = true;
            this.setGamepadFromMouse(x, y);
            return;
        }

        const target = this.hitTargets.find((candidate) =>
            x >= candidate.x && x < candidate.x + candidate.width && y === candidate.y
        );
        target?.action();
    }

    private async perform(action: TuiAction) {
        if (this.busy) return;

        const opMode = this.selectedOpMode();
        if ((action === 'init' || action === 'start') && !opMode?.name) {
            this.status = 'Select an opmode first';
            this.render();
            return;
        }

        this.busy = true;
        const actionLabel = { init: 'Initializing', start: 'Starting', stop: 'Stopping', refresh: 'Refreshing', restart: 'Restarting' }[action];
        this.status = action === 'refresh' ? 'Refreshing opmodes...' : `${actionLabel} ${opMode?.name || 'robot'}...`;
        this.render();

        try {
            if (action === 'refresh') {
                const selectedName = opMode?.name;
                this.allOpModes = sortOpModes(await httpJson<OpMode[]>(this.port, '/opmodes'));
                this.applySearch();
                this.selected = Math.max(0, this.opModes.findIndex((candidate) => candidate.name === selectedName));
                this.firstVisible = 0;
                this.keepSelectionVisible();
                this.status = `Loaded ${this.opModes.length} opmodes`;
            } else if (action === 'stop') {
                await httpJson<Record<string, unknown>>(this.port, '/opmode/stop', 'POST');
                this.status = 'Robot stopped';
            } else if (action === 'restart') {
                await httpJson<Record<string, unknown>>(this.port, '/robot/restart', 'POST');
                this.status = 'Robot restart requested';
            } else {
                const path = action === 'init' ? '/opmode/init' : '/opmode/start';
                const body = action === 'start' ? { name: opMode!.name, noInit: this.noInit } : { name: opMode!.name };
                await httpJson<Record<string, unknown>>(this.port, path, 'POST', body);
                this.status = `${action === 'init' ? 'Initialized' : 'Started'} ${opMode!.name}`;
            }
        } catch (error) {
            this.status = `Error: ${errorMessage(error)}`;
        } finally {
            this.busy = false;
            this.render();
        }
    }

    private quit() {
        if (this.draggingGamepad || this.gamepadX !== 0 || this.gamepadY !== 0) {
            this.draggingGamepad = false;
            this.queueGamepad(0, 0);
        }
        this.resolve?.();
    }

    private render() {
        if (this.closed) return;
        const width = Math.max(48, process.stdout.columns || 100);
        const height = Math.max(12, process.stdout.rows || 24);
        const leftWidth = Math.min(68, Math.max(36, Math.floor(width * 0.6)));
        const rightWidth = Math.max(12, width - leftWidth - 3);
        const footerTop = Math.max(7, height - 2);
        const rows = Array.from({ length: height }, () => '');
        this.hitTargets = [];

        const setRow = (index: number, value: string) => {
            if (index >= 0 && index < rows.length) rows[index] = value;
        };
        const columns = (left: string, right: string) =>
            `${padAnsi(left, leftWidth)} │ ${clipAnsi(right, rightWidth)}`;

        setRow(0, `${BOLD}FTC Driver Station${RESET}  ${DIM}(click controls · ↑/↓/j/k select · / search · q quit)${RESET}`);
        setRow(1, `Connection: ${this.health.robot || 'unknown'} via ${this.health.transport}    ${this.busy ? `${BOLD}${this.status}${RESET}` : this.status}`);
        setRow(3, columns(`${BOLD}OpModes (${this.opModes.length})${RESET}`, `${BOLD}Live telemetry${RESET}`));

        const right = [
            ...paneLines('Telemetry', this.telemetry, false),
            '',
            ...paneLines('System messages', this.system, true),
        ];
        const visibleCount = Math.max(1, footerTop - 4);
        const { gamepadRows, opModeRows } = leftPanelLayout(visibleCount);
        const gamepadLines = Array.from({ length: gamepadRows }, () => '');
        if (gamepadRows) gamepadLines[0] = `${BOLD}Gamepad 1${RESET}  ${DIM}drag left stick${RESET}`;
        const controlTop = 1;
        const controlWidth = Math.min(17, Math.max(9, Math.floor(leftWidth * 0.3)));
        const controlHeight = Math.min(7, Math.max(3, gamepadRows - controlTop));
        const controlLeft = Math.floor((leftWidth - controlWidth) / 2);
        this.gamepadBounds = {
            x: controlLeft + 1,
            y: 7 + opModeRows,
            width: controlWidth,
            height: controlHeight,
        };
        const knobX = Math.round((this.gamepadX + 1) / 2 * (controlWidth - 1));
        const knobY = Math.round((this.gamepadY + 1) / 2 * (controlHeight - 1));
        for (let row = 0; row < controlHeight; row++) {
            gamepadLines[controlTop + row] = `${' '.repeat(controlLeft)}${gamepadSquareLine(controlWidth, knobX, row, knobY)}`;
        }

        for (let row = 0; row < opModeRows; row++) {
            const index = this.firstVisible + row;
            const left = index < this.opModes.length ? opModeLabel(this.opModes[index]) : '';
            const selected = index === this.selected && index < this.opModes.length;
            const leftText = selected ? `${SELECTED}> ${left}${RESET}` : `  ${left}`;
            setRow(4 + row, columns(leftText, right[row] || ''));

            if (index < this.opModes.length) {
                this.hitTargets.push({
                    x: 1,
                    y: 5 + row,
                    width: leftWidth,
                    action: () => {
                        this.selected = index;
                        this.keepSelectionVisible();
                        this.render();
                    },
                });
            }
        }

        if (gamepadRows) {
            const dividerRow = 4 + opModeRows;
            setRow(dividerRow, columns(`${DIM}${'─'.repeat(leftWidth)}${RESET}`, right[opModeRows] || ''));
            for (let row = 0; row < gamepadRows; row++) {
                setRow(dividerRow + 1 + row, columns(gamepadLines[row], right[opModeRows + 1 + row] || ''));
            }
        }

        setRow(footerTop, `${DIM}${'─'.repeat(Math.max(0, width))}${RESET}`);
        const buttons = [
            { key: 'I', label: 'Init', action: () => void this.perform('init') },
            { key: 'S', label: 'Start', action: () => void this.perform('start') },
            { key: 'Space', label: 'Stop', action: () => void this.perform('stop') },
            { key: 'R', label: 'Refresh', action: () => void this.perform('refresh') },
            { key: 'X', label: 'Restart', action: () => void this.perform('restart') },
            { key: 'Q', label: 'Quit', action: () => this.quit() },
        ];
        let buttonX = 1;
        let buttonText = '';
        for (const button of buttons) {
            const label = `[${button.key}] ${button.label}`;
            buttonText += `${buttonText ? '  ' : ''}${label}`;
            this.hitTargets.push({ x: buttonX, y: footerTop + 2, width: label.length, action: button.action });
            buttonX += label.length + 2;
        }
        setRow(footerTop + 1, this.searching
            ? clipAnsi(`${BOLD}/${this.search}${RESET}  type to filter   Enter keep   Esc clear`, width)
            : clipAnsi(buttonText, width));

        process.stdout.write(`\x1b[2J\x1b[H${rows.join('\n')}`);
    }
}

export async function runTui(options: CliOptions) {
    const health = await ensureDaemon(options);
    const opModes = await httpJson<OpMode[]>(options.serverPort, '/opmodes');
    await new DriverStationTui(options.serverPort, opModes, health, options.noInit).run();
}
