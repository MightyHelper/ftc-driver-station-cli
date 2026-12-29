import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';

export type UdpTransportStrategy = 'auto' | 'node' | 'powershell';

export interface UdpDatagram {
    data: Uint8Array;
    address: string;
    port: number;
}

export interface UdpTransport {
    readonly name: string;
    onMessage(listener: (datagram: UdpDatagram) => void): void;
    onError(listener: (error: Error) => void): void;
    bind(port: number): Promise<void>;
    send(data: Uint8Array, port: number, address: string): Promise<void>;
    close(): void;
}

export class NodeUdpTransport implements UdpTransport {
    readonly name = 'node';

    private socket: any;
    private messageListener?: (datagram: UdpDatagram) => void;
    private errorListener?: (error: Error) => void;

    onMessage(listener: (datagram: UdpDatagram) => void) {
        this.messageListener = listener;
    }

    onError(listener: (error: Error) => void) {
        this.errorListener = listener;
    }

    bind(port: number) {
        this.socket = createSocket('udp4');
        this.socket.on('message', (data: Uint8Array, from: { address: string; port: number }) => {
            this.messageListener?.({ data, address: from.address, port: from.port });
        });
        this.socket.on('error', (error: Error) => this.errorListener?.(error));

        return new Promise<void>((resolve, reject) => {
            const onError = (error: Error) => {
                this.socket?.off('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                this.socket.off('error', onError);
                resolve();
            };

            this.socket.once('error', onError);
            this.socket.once('listening', onListening);
            this.socket.bind(port);
        });
    }

    send(data: Uint8Array, port: number, address: string) {
        return new Promise<void>((resolve, reject) => {
            this.socket.send(Buffer.from(data), port, address, (error: Error | null) => {
                if (error) reject(error);
                else resolve();
            });
        });
    }

    close() {
        if (!this.socket) return;

        try {
            this.socket.close();
        } catch {
            // The socket may already be closed after a bind error.
        }
        this.socket = undefined;
    }
}

// The bridge has one persistent Windows UdpClient. Node and PowerShell use a
// small TCP control channel because redirected PowerShell stdin is not
// reliably readable from a WSL child process. Node sends commands as
// SEND|host|port|base64 and receives PACKET|host|port|base64 lines back.
const POWERSHELL_UDP_BRIDGE = String.raw`
$ErrorActionPreference = "Stop"
$udp = [System.Net.Sockets.UdpClient]::new()
$udp.Client.SetSocketOption(
    [System.Net.Sockets.SocketOptionLevel]::Socket,
    [System.Net.Sockets.SocketOptionName]::ReuseAddress,
    $true)
$udp.Client.Bind([System.Net.IPEndPoint]::new(
    [System.Net.IPAddress]::Any, __PORT__))
$tcp = [System.Net.Sockets.TcpClient]::new()
$tcp.NoDelay = $true
$tcp.Connect("__CONTROL_HOST__", __CONTROL_PORT__)
$stream = $tcp.GetStream()
$writer = [System.IO.StreamWriter]::new($stream, [System.Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
$writer.WriteLine("READY")
$pendingInput = ""
$addressCache = @{}
$readBuffer = [byte[]]::new(4096)

try {
    while ($true) {
        while ($stream.DataAvailable) {
            $count = $stream.Read($readBuffer, 0, $readBuffer.Length)
            if ($count -le 0) { return }
            $pendingInput += [System.Text.Encoding]::UTF8.GetString($readBuffer, 0, $count)
        }

        while (($newline = $pendingInput.IndexOf([char]10)) -ge 0) {
            $line = $pendingInput.Substring(0, $newline).TrimEnd([char]13)
            $pendingInput = $pendingInput.Substring($newline + 1)

            $parts = $line.Split('|', 4)
            if ($parts.Length -ne 4 -or $parts[0] -ne "SEND") {
                throw "Invalid UDP bridge command"
            }

            $address = $addressCache[$parts[1]]
            if ($null -eq $address) {
                $addresses = [System.Net.Dns]::GetHostAddresses($parts[1])
                $address = $addresses | Where-Object {
                    $_.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork
                } | Select-Object -First 1
                if ($null -eq $address) { throw "Could not resolve IPv4 address: $($parts[1])" }
                $addressCache[$parts[1]] = $address
            }

            $bytes = [System.Convert]::FromBase64String($parts[3])
            $endpoint = [System.Net.IPEndPoint]::new($address, [int]$parts[2])
            [void]$udp.Send($bytes, $bytes.Length, $endpoint)
        }

        if ($udp.Client.Available -gt 0) {
            $remote = [System.Net.IPEndPoint]::new([System.Net.IPAddress]::Any, 0)
            $bytes = $udp.Receive([ref]$remote)
            $base64 = [System.Convert]::ToBase64String($bytes)
            $writer.WriteLine("PACKET|$($remote.Address)|$($remote.Port)|$base64")
        }

        # Yield without adding a millisecond timer floor; DataAvailable/Available remain bounded.
        [System.Threading.Thread]::Sleep(0)
    }
} finally {
    $writer.Dispose()
    $tcp.Dispose()
    $udp.Dispose()
}
`;

function localIPv4() {
    const interfaces = networkInterfaces();
    const candidates = Object.entries(interfaces).flatMap(([name, addresses]) =>
        (addresses || [])
            .filter((address: any) => !address.internal && (address.family === 4 || address.family === 'IPv4'))
            .map((address: any) => ({ name, address: address.address }))
    );

    return candidates.find((candidate) => candidate.name === 'eth0')?.address || candidates[0]?.address;
}

function errorFromUnknown(error: unknown) {
    return error instanceof Error ? error : new Error(String(error));
}

export class PowerShellUdpTransport implements UdpTransport {
    readonly name = 'powershell';

    private readonly powershellPath: string;
    private child: any;
    private server: any;
    private controlSocket: any;
    private messageListener?: (datagram: UdpDatagram) => void;
    private errorListener?: (error: Error) => void;
    private closed = false;
    private startupTimer?: ReturnType<typeof setTimeout>;

    constructor(powershellPath = 'powershell.exe') {
        this.powershellPath = powershellPath;
    }

    onMessage(listener: (datagram: UdpDatagram) => void) {
        this.messageListener = listener;
    }

    onError(listener: (error: Error) => void) {
        this.errorListener = listener;
    }

    bind(port: number) {
        this.closed = false;
        const controlHost = process.platform === 'linux' ? localIPv4() : '127.0.0.1';
        if (!controlHost) return Promise.reject(new Error('Could not determine a local IPv4 address for the PowerShell bridge'));

        this.server = createServer();

        return new Promise<void>((resolve, reject) => {
            let ready = false;
            let settled = false;
            let stderr = '';

            const fail = (error: Error) => {
                if (settled) {
                    this.errorListener?.(error);
                    return;
                }
                settled = true;
                clearTimeout(this.startupTimer);
                reject(error);
            };

            this.server.on('error', (error: Error) => {
                if (settled) this.errorListener?.(error);
                else fail(error);
            });
            this.server.listen(0, '0.0.0.0', () => {
                const controlPort = this.server.address().port;
                const script = POWERSHELL_UDP_BRIDGE
                    .replace('__PORT__', String(port))
                    .replace('__CONTROL_HOST__', controlHost)
                    .replace('__CONTROL_PORT__', String(controlPort));

                this.child = spawn(this.powershellPath, [
                    '-NoLogo',
                    '-NoProfile',
                    '-NonInteractive',
                    '-ExecutionPolicy',
                    'Bypass',
                    '-Command',
                    script,
                ], { stdio: ['ignore', 'ignore', 'pipe'] });

                this.child.stderr.on('data', (data: Uint8Array) => {
                    stderr += Buffer.from(data).toString();
                });
                this.child.on('error', (error: Error) => fail(error));
                this.child.on('exit', (code: number, signal: string) => {
                    if (this.closed) return;
                    const details = stderr.trim() || `PowerShell exited with ${signal || `code ${code}`}`;
                    fail(new Error(details));
                });

                this.startupTimer = setTimeout(() => fail(new Error('PowerShell UDP bridge did not become ready')), 5000);
            });

            this.server.on('connection', (socket: any) => {
                if (this.controlSocket) {
                    socket.destroy();
                    return;
                }

                this.controlSocket = socket;
                socket.setNoDelay(true);
                socket.setEncoding('utf8');
                socket.on('data', (data: string) => this.handleControlData(data, () => {
                    if (!ready) {
                        ready = true;
                        settled = true;
                        clearTimeout(this.startupTimer);
                        resolve();
                    }
                }));
                socket.on('error', (error: Error) => fail(error));
                socket.on('close', () => {
                    if (!this.closed) fail(new Error('PowerShell UDP bridge control channel closed'));
                });
            });
        });
    }

    private controlBuffer = '';

    private handleControlData(data: string, onReady: () => void) {
        this.controlBuffer += data;

        while (true) {
            const newline = this.controlBuffer.indexOf('\n');
            if (newline < 0) return;

            const line = this.controlBuffer.slice(0, newline).replace(/\r$/, '');
            this.controlBuffer = this.controlBuffer.slice(newline + 1);

            if (line === 'READY') {
                onReady();
                continue;
            }
            if (!line.startsWith('PACKET|')) continue;

            const parts = line.split('|', 4);
            if (parts.length !== 4) {
                this.errorListener?.(new Error('Invalid packet from PowerShell UDP bridge'));
                continue;
            }

            try {
                this.messageListener?.({
                    address: parts[1],
                    port: Number(parts[2]),
                    data: new Uint8Array(Buffer.from(parts[3], 'base64')),
                });
            } catch (error) {
                this.errorListener?.(errorFromUnknown(error));
            }
        }
    }

    send(data: Uint8Array, port: number, address: string) {
        if (!this.controlSocket || this.controlSocket.destroyed || this.closed) {
            return Promise.reject(new Error('PowerShell UDP bridge is not running'));
        }

        this.controlSocket.write(`SEND|${address}|${port}|${Buffer.from(data).toString('base64')}\n`);
        return Promise.resolve();
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.startupTimer);

        this.controlSocket?.destroy();
        try {
            this.server?.close();
        } catch {
            // The server may already be closed after a startup failure.
        }
        if (this.child && !this.child.killed) this.child.kill();

        this.controlSocket = undefined;
        this.server = undefined;
        this.child = undefined;
    }
}

export function isWsl() {
    if (process.platform !== 'linux') return false;
    if (process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME) return true;

    try {
        return /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
    } catch {
        return false;
    }
}

export function createUdpTransport(strategy: UdpTransportStrategy = 'auto', powershellPath?: string): UdpTransport {
    if (strategy === 'powershell' || strategy === 'auto' && isWsl()) {
        return new PowerShellUdpTransport(powershellPath);
    }
    return new NodeUdpTransport();
}
