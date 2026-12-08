import { quoteForPowerShell } from '../../../src/guestSetup/quoteForPowerShell';

/**
 * Scripts for the windowsAdb role that probe the ADB service from inside the guest. Each
 * prints one line of JSON, so that a test can tell a refusal from a timeout and from a
 * tunnel that never opened.
 */

/** Where an ssh probe listens in the guest. Not the launcher's port, which the tunnel under test holds. */
export const PROBE_LOCAL_PORT = 15038;

/** What the ADB client says first, to ask a server for its version. */
const ADB_VERSION_REQUEST = '000Chost:version';

export interface TcpProbeResult {
  /** `connected`, `timeout`, or the socket error: `ConnectionRefused`, `HostUnreachable`, and so on. */
  connect: string;
  /** What the other end sent before it was sent anything, if the probe listened first. */
  banner?: string;
  /** What came back to the ADB version request, if sent: text, `closed`, or `timeout`. */
  reply?: string;
}

/**
 * Connects from the guest. An SSH server speaks first, so `listenFirst` reads what it says.
 * `sendAdbRequest` then asks the question an ADB client asks, and reads the answer.
 */
export function buildTcpProbe(
  host: string,
  port: number,
  { listenFirst = false, sendAdbRequest = false } = {},
): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'function Read-Some($stream) {',
    '  $buffer = New-Object byte[] 64',
    '  try {',
    '    $count = $stream.Read($buffer, 0, 64)',
    "    if ($count -gt 0) { return [Text.Encoding]::ASCII.GetString($buffer, 0, $count) } else { return 'closed' }",
    "  } catch [IO.IOException] { return 'timeout' } catch { return 'closed' }",
    '}',
    '$result = [ordered]@{}',
    '$client = New-Object Net.Sockets.TcpClient',
    'try {',
    `  $task = $client.ConnectAsync(${quoteForPowerShell(host)}, ${port})`,
    "  if (-not $task.Wait(10000)) { $result.connect = 'timeout' }",
    '  else {',
    "    $result.connect = 'connected'",
    '    $stream = $client.GetStream()',
    '    $stream.ReadTimeout = 10000',
    listenFirst ? '    $result.banner = Read-Some $stream' : '',
    sendAdbRequest
      ? [
          `    $request = [Text.Encoding]::ASCII.GetBytes(${quoteForPowerShell(ADB_VERSION_REQUEST)})`,
          '    try { $stream.Write($request, 0, $request.Length); $result.reply = Read-Some $stream }',
          "    catch { $result.reply = 'closed' }",
        ].join('\n')
      : '',
    '  }',
    '} catch {',
    '  $failure = $_.Exception',
    '  while ($failure.InnerException) { $failure = $failure.InnerException }',
    '  $result.connect = if ($failure -is [Net.Sockets.SocketException]) { $failure.SocketErrorCode.ToString() } else { $failure.Message }',
    '} finally { $client.Close() }',
    'ConvertTo-Json -Compress $result',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export interface SshProbeOptions {
  /** `wrong` is a key pair made in the guest, which the service has never enrolled. */
  key: 'forwarding' | 'wrong';
  /** The host to connect to. By default the host the launcher was provisioned with. */
  host?: string;
  /** What ssh is asked to do besides connect. */
  request:
    | {
        /** `-L`: ssh listens in the guest, and the probe then asks the ADB server's question through it. */
        forward: string;
      }
    | {
        /** Other ssh options, then an optional remote command, run to completion. */
        options: string[];
        command?: string;
      };
}

export interface SshProbeResult {
  /** `listening` once ssh had authenticated and was holding its forward, `exited` when it ended first. */
  outcome: 'listening' | 'exited' | 'running';
  exitCode?: number;
  /** For a forward: what came back through it. `OKAY...`, `closed` or `timeout`. */
  reply?: string;
  /** What ssh logged, which says why it ended. */
  log: string;
}

/**
 * Runs the Windows OpenSSH client the way the launcher does, with the pinned host key and
 * no prompts, so that only the key and the request differ from a working tunnel.
 */
export function buildSshProbe({ key, host, request }: SshProbeOptions): string {
  const forward = 'forward' in request;
  const requestArguments = forward
    ? `'-N', '-o', 'ExitOnForwardFailure=yes', '-L', ${quoteForPowerShell(`127.0.0.1:${PROBE_LOCAL_PORT}:${request.forward}`)}`
    : [...request.options, '-o', 'ExitOnForwardFailure=yes']
        .map((option) => quoteForPowerShell(option))
        .join(', ');
  return [
    "$ErrorActionPreference = 'Stop'",
    "$folder = Join-Path $env:LOCALAPPDATA 'susentorno-adb'",
    '$settings = [IO.File]::ReadAllText((Join-Path $folder "settings.json")) | ConvertFrom-Json',
    "$ssh = Join-Path $env:SystemRoot 'System32\\OpenSSH\\ssh.exe'",
    key === 'wrong'
      ? [
          "$wrong = Join-Path $folder 'wrong_key'",
          "if (-not (Test-Path -LiteralPath $wrong)) { & (Join-Path $env:SystemRoot 'System32\\OpenSSH\\ssh-keygen.exe') -q -t ed25519 -N '\"\"' -f $wrong | Out-Null }",
          "$keyFile = 'wrong_key'",
        ].join('\n')
      : "$keyFile = 'forwarding_key'",
    "$log = 'probe.log'",
    'Remove-Item -LiteralPath (Join-Path $folder $log) -Force -ErrorAction SilentlyContinue',
    `$target = ${host === undefined ? '"adb@$($settings.sshHost)"' : quoteForPowerShell(`adb@${host}`)}`,
    '$arguments = @(',
    "  '-F', 'none', '-T', '-n', '-E', $log, '-i', $keyFile",
    "  '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'PreferredAuthentications=publickey'",
    "  '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no'",
    "  '-o', 'UserKnownHostsFile=known_hosts', '-o', 'GlobalKnownHostsFile=known_hosts'",
    "  '-o', 'ConnectTimeout=10', '-p', \"$($settings.sshPort)\"",
    `  ${requestArguments}`,
    '  $target',
    forward || request.command === undefined ? '' : `  ${quoteForPowerShell(request.command)}`,
    ')',
    '$process = Start-Process -FilePath $ssh -ArgumentList $arguments -WorkingDirectory $folder -WindowStyle Hidden -PassThru',
    '$result = [ordered]@{}',
    '$deadline = [DateTime]::UtcNow.AddSeconds(40)',
    forward
      ? [
          'while (-not $process.HasExited -and [DateTime]::UtcNow -lt $deadline) {',
          `  if (Get-NetTCPConnection -State Listen -LocalPort ${PROBE_LOCAL_PORT} -ErrorAction SilentlyContinue) { $result.outcome = 'listening'; break }`,
          '  Start-Sleep -Milliseconds 200',
          '}',
          "if ($result.outcome -eq 'listening') {",
          '  $client = New-Object Net.Sockets.TcpClient',
          '  try {',
          `    $client.Connect('127.0.0.1', ${PROBE_LOCAL_PORT})`,
          '    $stream = $client.GetStream(); $stream.ReadTimeout = 10000',
          `    $request = [Text.Encoding]::ASCII.GetBytes(${quoteForPowerShell(ADB_VERSION_REQUEST)}); $stream.Write($request, 0, $request.Length)`,
          '    $buffer = New-Object byte[] 16',
          '    try { $count = $stream.Read($buffer, 0, 16); $result.reply = if ($count -gt 0) { [Text.Encoding]::ASCII.GetString($buffer, 0, $count) } else { "closed" } }',
          '    catch [IO.IOException] { $result.reply = if ($client.Connected) { "timeout" } else { "closed" } }',
          "    catch { $result.reply = 'closed' }",
          '  } catch { $result.reply = "closed" } finally { $client.Close() }',
          '  Start-Sleep -Seconds 1',
          '}',
        ].join('\n')
      : '[void] $process.WaitForExit(40000)',
    'if ($process.HasExited) { $result.exitCode = $process.ExitCode; if (-not $result.outcome) { $result.outcome = "exited" } }',
    'else { if (-not $result.outcome) { $result.outcome = "running" }; Stop-Process -Id $process.Id -Force; [void] $process.WaitForExit(10000) }',
    '$result.log = if (Test-Path -LiteralPath (Join-Path $folder $log)) { [IO.File]::ReadAllText((Join-Path $folder $log)).Trim() } else { "" }',
    'ConvertTo-Json -Compress $result',
  ]
    .filter((line) => line !== '')
    .join('\n');
}
