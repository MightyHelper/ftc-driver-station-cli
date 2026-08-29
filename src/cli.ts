#!/usr/bin/env node

import RobocolDaemon, {
    DAEMON_HOST,
    type DaemonOptions,
} from './daemon';
import { parseArgs, usage } from './cliArgs';
import { ensureDaemon, httpJson } from './daemonClient';
import {
    CliError,
    errorMessage,
    type CliOptions,
    type DaemonHealth,
    type OpMode,
} from './cliTypes';
import { printOpModes } from './opmodeOutput';
import { streamTelemetry } from './telemetryRenderer';
import { runTui } from './tui';

function fail(message: string): never {
    throw new CliError(message);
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
            const health = await new Promise<Partial<DaemonHealth>>((resolve) => {
                const timer = setTimeout(() => resolve({ error: 'connection failed' }), 1000);
                httpJson<DaemonHealth>(options.serverPort, '/health').then((value) => {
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

export async function run(args: string[]) {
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
        console.log(JSON.stringify(await httpJson<DaemonHealth>(options.serverPort, '/health'), null, options.json ? 2 : 0));
        return;
    }

    if (command === 'shutdown') {
        if (operands.length) fail('shutdown does not take an opmode name');
        console.log(JSON.stringify(await httpJson<Record<string, unknown>>(options.serverPort, '/shutdown', 'POST'), null, options.json ? 2 : 0));
        return;
    }

    if (command === 'tui' || command === 'ui') {
        if (operands.length) fail('tui does not take an opmode name');
        await runTui(options);
        return;
    }

    await ensureDaemon(options);

    if (command === 'list' || command === 'opmodes' || command === 'list-opmodes') {
        if (operands.length) fail('list does not take an opmode name');
        printOpModes(await httpJson<OpMode[]>(options.serverPort, '/opmodes'), options.json);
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

        const result = await httpJson<Record<string, unknown>>(options.serverPort, path, 'POST', body);
        if (options.json) console.log(JSON.stringify(result));
        else console.error(`${command === 'init' ? 'Initialized' : 'Started'} ${name}`);

        if (options.telemetry) await streamTelemetry(options.serverPort, options);
        return;
    }

    if (command === 'stop') {
        if (operands.length) fail('stop does not take an opmode name');
        const result = await httpJson<Record<string, unknown>>(options.serverPort, '/opmode/stop', 'POST');
        if (options.json) console.log(JSON.stringify(result));
        else console.error('Robot stopped');
        return;
    }

    fail(`unknown command: ${command}`);
}

if (require.main === module) {
    run(process.argv.slice(2)).catch((error) => {
        if (error instanceof Error && error.message) {
            console.error(`Error: ${error.message}`);
            if (error instanceof CliError) console.error('Run "ftc-cli --help" for usage.');
        }
        process.exitCode = error instanceof CliError ? error.exitCode : 1;
    });
}
