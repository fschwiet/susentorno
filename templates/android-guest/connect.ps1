# The ADB launcher, installed in a guest by src/android/guestAdb.ts and run through
# connect.cmd, which works under the default execution policy. It opens a background
# SSH tunnel to the host's ADB service, or reuses its own, and prints the adb.exe
# command to use. Standard output carries that command and nothing else.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$folder = $PSScriptRoot
$pidFile = Join-Path $folder 'tunnel.pid'
$logFile = Join-Path $folder 'tunnel.log'
$ssh = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh.exe'

function Write-Note([string] $Text) {
    [Console]::Error.WriteLine("susentorno ADB: $Text")
}

function Stop-Launcher([string] $Text) {
    Write-Note $Text
    exit 1
}

# Two launchers at once would each open a tunnel. The lock ends with this process.
function Enter-Lock {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while ($true) {
        try {
            return [IO.File]::Open((Join-Path $folder 'connect.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
        }
        catch [IO.IOException] {
            if ([DateTime]::UtcNow -gt $deadline) {
                Stop-Launcher 'another launcher has been running for a minute. Close it, then rerun the launcher.'
            }
            Start-Sleep -Milliseconds 200
        }
    }
}

# The process listening where the tunnel would, if there is one.
function Get-PortOwner([int] $Port) {
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPort -eq $Port -and $_.LocalAddress -in '127.0.0.1', '0.0.0.0', '::' } |
        Select-Object -First 1 -ExpandProperty OwningProcess
}

# Only the process ID and name, because a launcher that is not elevated can read
# no more than that of a tunnel opened by one that is.
function Test-OwnTunnel([int] $ProcessId) {
    if (-not (Test-Path -LiteralPath $pidFile)) { return $false }
    $recorded = ([IO.File]::ReadAllText($pidFile)).Trim() -as [int]
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($recorded -eq $ProcessId -and $process -and $process.ProcessName -eq 'ssh')
}

function Stop-Tunnel([int] $ProcessId) {
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    Wait-Process -Id $ProcessId -Timeout 10 -ErrorAction SilentlyContinue
}

# Asks the ADB server for its version: 'answered', 'refused' when the tunnel works but
# the host has no server to offer, or 'stalled' when the tunnel carries nothing.
function Test-Tunnel([int] $Port) {
    $client = New-Object Net.Sockets.TcpClient
    try {
        $client.Connect('127.0.0.1', $Port)
        $stream = $client.GetStream()
        $stream.ReadTimeout = 10000
        $request = [Text.Encoding]::ASCII.GetBytes('000Chost:version')
        $stream.Write($request, 0, $request.Length)
        if ($stream.Read((New-Object byte[] 4), 0, 4) -gt 0) { return 'answered' }
        return 'refused'
    }
    catch {
        $failure = $_.Exception
        while ($failure.InnerException) { $failure = $failure.InnerException }
        if ($failure -is [Net.Sockets.SocketException] -and $failure.SocketErrorCode -eq 'TimedOut') {
            return 'stalled'
        }
        return 'refused'
    }
    finally {
        $client.Close()
    }
}

# Once ssh has exited, since it lets nobody read its log before that.
function Stop-ForFailedTunnel($Settings) {
    $log = if (Test-Path -LiteralPath $logFile) { [IO.File]::ReadAllText($logFile).Trim() }
    $port = $Settings.guestPort
    if ($log -match 'cannot listen to port|Could not request local forwarding') {
        Stop-Launcher "port $port on 127.0.0.1 is in use or reserved. Free it, then rerun the launcher."
    }
    if ($log -match 'Host key verification failed|Permission denied \(') {
        Stop-Launcher ("the ADB service at $($Settings.sshHost) does not match this guest's keys. " +
            "On the host, run 'susentorno android-setup-guest' for this VM, then rerun the launcher.")
    }
    $detail = if ($log) { " ($(($log -split '\r?\n')[-1].Trim()))" } else { '' }
    Stop-Launcher ("cannot reach the ADB service at $($Settings.sshHost):$($Settings.sshPort)$detail. " +
        "On the host, check that 'susentorno run-hosting --android' is running for this guest's environment " +
        'and isolation name, then rerun the launcher.')
}

# ssh runs in this folder so that its file names need no quoting, whatever the account
# is called. Start-Process without redirection passes on none of this process's
# handles, so a program that captures the launcher's output does not wait for ssh.
function Open-Tunnel($Settings) {
    Remove-Item -LiteralPath $logFile -Force -ErrorAction SilentlyContinue
    $options = @(
        '-F', 'none', '-N', '-T', '-n', '-E', 'tunnel.log'
        '-i', 'forwarding_key'
        '-o', 'IdentitiesOnly=yes'
        '-o', 'IdentityAgent=none'
        '-o', 'PreferredAuthentications=publickey'
        '-o', 'BatchMode=yes'
        '-o', 'StrictHostKeyChecking=yes'
        '-o', 'UserKnownHostsFile=known_hosts'
        '-o', 'GlobalKnownHostsFile=known_hosts'
        '-o', 'UpdateHostKeys=no'
        '-o', 'ExitOnForwardFailure=yes'
        '-o', 'ConnectTimeout=10'
        '-o', 'ServerAliveInterval=10'
        '-o', 'ServerAliveCountMax=3'
        '-L', "127.0.0.1:$($Settings.guestPort):$($Settings.relay)"
        '-p', "$($Settings.sshPort)"
        "adb@$($Settings.sshHost)"
    )
    $process = Start-Process -FilePath $ssh -ArgumentList $options -WorkingDirectory $folder -WindowStyle Hidden -PassThru
    [IO.File]::WriteAllText($pidFile, "$($process.Id)")

    # ssh listens only once it has checked the host's key and been accepted itself.
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while (-not $process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
        if ((Get-PortOwner $Settings.guestPort) -eq $process.Id) { return }
        Start-Sleep -Milliseconds 200
    }
    if (-not $process.HasExited) { Stop-Tunnel $process.Id }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    Stop-ForFailedTunnel $Settings
}

try {
    $settings = [IO.File]::ReadAllText((Join-Path $folder 'settings.json')) | ConvertFrom-Json
    $port = [int] $settings.guestPort
    if (-not (Test-Path -LiteralPath $ssh)) {
        Stop-Launcher "the Windows OpenSSH client is missing from $ssh. Install it, then rerun the launcher."
    }
    $lock = Enter-Lock

    $owner = Get-PortOwner $port
    $state = if ($owner -and (Test-OwnTunnel $owner)) { Test-Tunnel $port }
    if ($state -eq 'stalled') {
        Stop-Tunnel $owner
        $owner = Get-PortOwner $port
        $state = $null
    }
    if (-not $state) {
        if ($owner) {
            $name = (Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName
            Stop-Launcher ("port $port on 127.0.0.1 is in use by another process ($name, process ID $owner). " +
                'Free the port, then rerun the launcher.')
        }
        Open-Tunnel $settings
        $state = Test-Tunnel $port
    }
    $lock.Dispose()

    if ($state -ne 'answered') {
        Write-Note ('the tunnel is open, but the host is not serving a device right now. ' +
            'The output of run-hosting on the host says why.')
    }
    $adb = Join-Path $folder 'platform-tools\adb.exe'
    if ($adb -match '[^\w\\:.-]') {
        Write-Note "the path needs its quotes. In PowerShell, also put '& ' in front of the command."
        $adb = "`"$adb`""
    }
    [Console]::Out.WriteLine("$adb -H 127.0.0.1 -P $port")
}
catch {
    Stop-Launcher "the launcher failed: $($_.Exception.Message)"
}
