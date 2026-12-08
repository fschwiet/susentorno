import { constants, createHash, createPublicKey, publicEncrypt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WindowsGuestExecutor } from '../guestSetup/windows/guestExecutor';
import { quoteForPowerShell } from '../guestSetup/quoteForPowerShell';
import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import { adbLauncherDir } from '../templates';
import type { AdbClientFile } from './adbClient';
import { ADB_RELAY_DESTINATION } from './adbSshListener';
import type { AndroidAssignment } from './assignment';

/** Where the tunnel listens in the guest. Not 5037, which belongs to the guest's own ADB server. */
export const ADB_GUEST_PORT = 15037;

/**
 * How much of a client file one invocation carries. Base64 at each of two layers makes
 * the bridge's request 16/9 of this, which stays under 2 MiB, the default limit of the
 * .NET Framework JSON parser that Windows PowerShell uses.
 */
export const ADB_CHUNK_BYTES = 768 * 1024;

const OPERATION_TIMEOUT_MS = 2 * 60_000;
const KEY_FILE = 'forwarding_key';
/** Well under what OAEP with SHA-1, the one padding .NET Framework offers here, fits in 2048 bits. */
const RSA_BLOCK_BYTES = 128;
const LAUNCHER = 'connect.cmd';
const RELAY = `${ADB_RELAY_DESTINATION.host}:${ADB_RELAY_DESTINATION.port}`;
const MAX_DETAIL_LENGTH = 400;

/** The guest could not be provisioned or cleaned; commands print the message as it is. */
export class GuestAdbError extends Error {}

type Executor = Pick<WindowsGuestExecutor, 'vmName' | 'invoke'>;

export interface ProvisionGuestAdbOptions {
  assignment: Pick<AndroidAssignment, 'sshHostKey' | 'forwardingKey'>;
  /** The Internal-switch host address the guest connects to. */
  hostIp: string;
  /** From loadAdbClientFiles. */
  clientFiles: readonly AdbClientFile[];
  sshPort?: number;
  guestPort?: number;
  onProgress?: (line: string) => void;
  signal?: AbortSignal;
}

export interface ProvisionedGuestAdb {
  /** What the guest user runs, as a full path in the guest. */
  launcherPath: string;
}

/**
 * Installs everything a guest needs to reach the ADB service in one folder of the guest
 * user account. Needs neither the service nor a device. Client files that already match
 * are not sent again, and a tunnel stays open unless something it depends on changed.
 * The private key goes last, so a failure before it leaves no new credential behind.
 *
 * Throws GuestAdbError for a problem in the guest, and WindowsGuestError when the guest
 * could not be reached or the caller cancelled. Rerunning completes a failed run.
 */
export async function provisionGuestAdb(
  executor: Executor,
  options: ProvisionGuestAdbOptions,
): Promise<ProvisionedGuestAdb> {
  const { assignment, hostIp, clientFiles, signal } = options;
  const sshPort = options.sshPort ?? ADB_SSH_PORT;
  const configuration = [
    ...['connect.ps1', LAUNCHER].map((name) => ({ name, data: readLauncherFile(name) })),
    {
      name: 'settings.json',
      data: Buffer.from(
        JSON.stringify({
          sshHost: hostIp,
          sshPort,
          relay: RELAY,
          guestPort: options.guestPort ?? ADB_GUEST_PORT,
        }),
      ),
    },
    {
      name: 'known_hosts',
      data: Buffer.from(knownHostsLine(hostIp, sshPort, assignment.sshHostKey.publicKey)),
    },
  ];
  // ssh rejects a private key without a final newline.
  const key = Buffer.from(`${assignment.forwardingKey.privateKey.trim()}\n`);
  const client = clientFiles.map((file) => ({ ...file, name: `platform-tools\\${file.name}` }));

  const found = await run(executor, 'inspect', INSPECT, signal, {
    names: [...client, ...configuration, { name: KEY_FILE }].map(({ name }) => name),
  });
  if (found.OpenSsh !== true) throw new GuestAdbError(describeMissingOpenSsh(executor.vmName));
  const installed = new Map(
    (found.Files as { Name: string; Sha256: string }[]).map((file) => [file.Name, file.Sha256]),
  );

  for (const file of client) {
    if (installed.get(file.name) === file.sha256) continue;
    options.onProgress?.(`sending ${file.name} (${Math.ceil(file.data.length / 1024)} KiB)`);
    await sendFile(executor, file, signal);
  }

  const unchanged = [...configuration, { name: KEY_FILE, data: key }].every(
    ({ name, data }) => installed.get(name) === digest(data),
  );
  if (!unchanged) {
    await run(executor, 'configure', CONFIGURE, signal, {
      files: configuration.map(({ name, data }) => ({ name, data: data.toString('base64') })),
    });
  }
  // Always, because it also restores the file's permissions.
  await installKey(executor, key, signal);
  return { launcherPath: `${String(found.Folder)}\\${LAUNCHER}` };
}

/**
 * Closes the tunnel and removes everything provisioning installed, whichever version
 * installed it. False when there was nothing. Fails like provisionGuestAdb.
 */
export async function removeGuestAdb(
  executor: Executor,
  { signal }: { signal?: AbortSignal } = {},
): Promise<{ removed: boolean }> {
  const result = await run(executor, 'remove', REMOVE, signal, { key: KEY_FILE });
  return { removed: result.Removed === true };
}

function digest(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** With CRLF, which cmd.exe needs, whatever line endings this package was checked out with. */
function readLauncherFile(name: string): Buffer {
  const text = readFileSync(join(adbLauncherDir(), name), 'utf8');
  return Buffer.from(text.replace(/\r?\n/g, '\r\n'));
}

function knownHostsLine(hostIp: string, port: number, publicKey: string): string {
  const [type, key] = publicKey.split(' ');
  return `[${hostIp}]:${port} ${type} ${key}\n`;
}

function describeMissingOpenSsh(vmName: string): string {
  return (
    `VM '${vmName}' does not have the Windows OpenSSH client, which the ADB tunnel needs. ` +
    'An isolated guest cannot download it. Either add it from a Windows Features on Demand ISO, in an ' +
    'elevated PowerShell in the guest (Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0 ' +
    '-LimitAccess -Source <folder>), or connect the VM to the Default Switch, run the same command without ' +
    "-LimitAccess and -Source, and isolate it again with 'susentorno setup-guest-windows'. Then rerun."
  );
}

async function sendFile(
  executor: Executor,
  { name, data, sha256 }: AdbClientFile,
  signal: AbortSignal | undefined,
): Promise<void> {
  for (let offset = 0; offset < data.length; offset += ADB_CHUNK_BYTES) {
    const chunk = Buffer.from(data.subarray(offset, offset + ADB_CHUNK_BYTES));
    await run(executor, 'append', APPEND, signal, {
      file: name,
      offset,
      data: chunk.toString('base64'),
    });
  }
  const { Outcome } = await run(executor, 'commit', COMMIT, signal, { file: name, sha256 });
  if (Outcome === 'mismatch') {
    throw new GuestAdbError(
      `${name} did not match its SHA-256 after it was sent to VM '${executor.vmName}', so it was discarded. Rerun to send it again.`,
    );
  }
}

/**
 * Windows PowerShell records some scripts whole in the guest's event log, where the key
 * would outlive its removal, and its errors quote the script that raised them. So no
 * script ever contains the key: the guest makes a one-time RSA key, and is sent the
 * forwarding key encrypted to it.
 */
async function installKey(
  executor: Executor,
  key: Buffer,
  signal: AbortSignal | undefined,
): Promise<void> {
  const oneTime = await run(executor, 'prepare-key', PREPARE_KEY, signal, { file: KEY_FILE });
  const jwk = (value: unknown): string =>
    Buffer.from(String(value), 'base64').toString('base64url');
  const publicKey = createPublicKey({
    key: { kty: 'RSA', n: jwk(oneTime.Modulus), e: jwk(oneTime.Exponent) },
    format: 'jwk',
  });
  const blocks: string[] = [];
  for (let offset = 0; offset < key.length; offset += RSA_BLOCK_BYTES) {
    const block = key.subarray(offset, offset + RSA_BLOCK_BYTES);
    blocks.push(
      publicEncrypt(
        { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
        block,
      ).toString('base64'),
    );
  }
  await run(executor, 'install-key', INSTALL_KEY, signal, { file: KEY_FILE, blocks });
}

type Verdict = Record<string, unknown>;

async function run(
  executor: Executor,
  operation: string,
  body: string,
  signal: AbortSignal | undefined,
  request: object,
): Promise<Verdict> {
  const result = await executor.invoke(buildScript(operation, body, request), {
    timeoutMs: OPERATION_TIMEOUT_MS,
    signal,
  });
  const verdict = result.exitCode === 0 ? parseVerdict(result.stdout) : null;
  if (verdict && verdict.Outcome !== 'error') return verdict;
  const detail = result.timedOut
    ? `it did not finish within ${OPERATION_TIMEOUT_MS / 60_000} minutes`
    : String(verdict?.Message ?? (result.stderr || result.stdout))
        .slice(0, MAX_DETAIL_LENGTH)
        .replace(/[.\s]+$/, '');
  throw new GuestAdbError(
    `the ADB '${operation}' operation failed on VM '${executor.vmName}': ${detail || `exit ${result.exitCode}`}. ` +
      'Check that the guest is healthy, then rerun.',
  );
}

function parseVerdict(stdout: string): Verdict | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === 'object' && parsed !== null && 'Outcome' in parsed ? parsed : null;
  } catch {
    return null;
  }
}

// --- Guest scripts ------------------------------------------------------------

/** Each body sets $result, from $request and $folder. Windows PowerShell 5.1 runs them. */
function buildScript(operation: string, body: string, request: object): string {
  return `# susentorno adb: ${operation}
$ErrorActionPreference = 'Stop'
$request = ${quoteForPowerShell(JSON.stringify(request))} | ConvertFrom-Json
$folder = Join-Path $env:LOCALAPPDATA 'susentorno-adb'
${FUNCTIONS}
$result = @{ Outcome = 'ok' }
try {
${body}
} catch {
  $result = @{ Outcome = 'error'; Message = $_.Exception.Message }
}
[Console]::Out.Write((ConvertTo-Json -Compress -Depth 4 $result))`;
}

/** Stop-Tunnel ends the one the launcher recorded. Its command line guards against a reused process ID. */
const FUNCTIONS = `function Get-Sha256([string] $Path) {
  $algorithm = [Security.Cryptography.SHA256]::Create()
  $stream = [IO.File]::Open($Path, 'Open', 'Read', 'Read, Delete')
  try { return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $stream.Dispose() }
}
# Created with permissions for this account alone, so that it never has wider ones.
function New-PrivateFile([string] $Path, [byte[]] $Bytes) {
  $account = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $security = New-Object Security.AccessControl.FileSecurity
  $security.SetOwner($account)
  $security.SetAccessRuleProtection($true, $false)
  $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($account, 'FullControl', 'Allow')))
  if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force }
  $stream = [IO.File]::Create($Path, 4096, 'None', $security)
  try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
}
function Stop-Found($Found) {
  foreach ($process in $Found) {
    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    Wait-Process -Id $process.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
  }
}
function Stop-Tunnel {
  $pidFile = Join-Path $folder 'tunnel.pid'
  if (-not (Test-Path -LiteralPath $pidFile)) { return }
  $id = ([IO.File]::ReadAllText($pidFile)).Trim() -as [int]
  Stop-Found (Get-CimInstance Win32_Process -Filter "Name = 'ssh.exe'" |
    Where-Object { $_.ProcessId -eq $id -and $_.CommandLine -like '*:${RELAY}*' })
  Remove-Item -LiteralPath $pidFile -Force
}
function Stop-ProgramsIn([string] $Prefix) {
  Stop-Found (Get-CimInstance Win32_Process |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($Prefix, 'OrdinalIgnoreCase') })
}`;

const INSPECT = `  $files = @(foreach ($name in $request.names) {
    $path = Join-Path $folder $name
    if (Test-Path -LiteralPath $path -PathType Leaf) {
      @{ Name = $name; Sha256 = Get-Sha256 $path }
    }
  })
  $result.OpenSsh = Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32\\OpenSSH\\ssh.exe')
  $result.Folder = $folder
  $result.Files = $files`;

const APPEND = `  $partial = Join-Path $folder ($request.file + '.partial')
  [void][IO.Directory]::CreateDirectory((Split-Path -Parent $partial))
  $bytes = [Convert]::FromBase64String($request.data)
  $mode = if ($request.offset -eq 0) { 'Create' } else { 'Append' }
  $stream = [IO.File]::Open($partial, $mode, 'Write')
  try {
    if ($stream.Position -ne $request.offset) { throw 'an earlier part of the file is missing' }
    $stream.Write($bytes, 0, $bytes.Length)
  } finally { $stream.Dispose() }`;

const COMMIT = `  $path = Join-Path $folder $request.file
  $partial = $path + '.partial'
  if ((Get-Sha256 $partial) -ne $request.sha256) {
    Remove-Item -LiteralPath $partial -Force
    $result.Outcome = 'mismatch'
  } else {
    # A running adb.exe cannot be replaced, nor can a library it has loaded.
    if (Test-Path -LiteralPath $path) { Stop-ProgramsIn ((Split-Path -Parent $path) + '\\') }
    Move-Item -LiteralPath $partial -Destination $path -Force
  }`;

const CONFIGURE = `  Stop-Tunnel
  [void][IO.Directory]::CreateDirectory($folder)
  foreach ($file in $request.files) {
    [IO.File]::WriteAllBytes((Join-Path $folder $file.name), [Convert]::FromBase64String($file.data))
  }`;

const PREPARE_KEY = `  $rsa = New-Object Security.Cryptography.RSACryptoServiceProvider 2048
  $rsa.PersistKeyInCsp = $false
  New-PrivateFile (Join-Path $folder ($request.file + '.rsa')) $rsa.ExportCspBlob($true)
  $public = $rsa.ExportParameters($false)
  $result.Modulus = [Convert]::ToBase64String($public.Modulus)
  $result.Exponent = [Convert]::ToBase64String($public.Exponent)`;

const INSTALL_KEY = `  $path = Join-Path $folder $request.file
  $rsa = New-Object Security.Cryptography.RSACryptoServiceProvider
  $rsa.PersistKeyInCsp = $false
  $rsa.ImportCspBlob([IO.File]::ReadAllBytes($path + '.rsa'))
  Remove-Item -LiteralPath ($path + '.rsa') -Force
  [byte[]] $bytes = foreach ($block in $request.blocks) { $rsa.Decrypt([Convert]::FromBase64String($block), $true) }
  New-PrivateFile $path $bytes`;

/** The key goes first, so that nothing left behind by a failure can still connect. */
const REMOVE = `  $result.Removed = Test-Path -LiteralPath $folder
  if ($result.Removed) {
    $key = Join-Path $folder $request.key
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Force }
    Stop-Tunnel
    Stop-ProgramsIn ($folder + '\\')
    Remove-Item -LiteralPath $folder -Recurse -Force
  }`;
