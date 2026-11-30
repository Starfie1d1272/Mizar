# Export only bounded error codes; raw PowerShell errors never cross desktop IPC.
function Write-Cs2OperationFailure {
    param([System.Management.Automation.ErrorRecord]$Failure, [string]$Stage)
    [Console]::Error.WriteLine(($Failure | Format-List * -Force | Out-String))
    $code = [string]$Failure.Exception.Data['MizarCode']
    if (-not $code) {
        $code = if ($Failure.Exception -is [UnauthorizedAccessException] -or $Failure.CategoryInfo.Category -eq 'PermissionDenied') { 'access-denied' } else { 'operation-failed' }
    }
    $diagnostic = @{ code = $code; stage = $Stage }
    try { Write-JsonFile -Path (Join-Path $script:StateRoot 'data\cs2-last-error.json') -Value $diagnostic } catch { }
    @{ error = $diagnostic } | ConvertTo-Json -Compress
}


Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
# The desktop reads pipes as UTF-8 even when PowerShell has no console.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$script:BundleRoot = Split-Path -Parent $PSScriptRoot
$script:ProductRoot = Split-Path -Parent $script:BundleRoot
$script:StateRoot = Join-Path $script:ProductRoot 'state'
if (-not $env:MIZAR_STATE_ROOT -and (Test-Path -LiteralPath (Join-Path $script:ProductRoot 'installed.flag'))) {
    if (-not $env:LOCALAPPDATA) { throw '用户数据目录不可用' }
    $script:StateRoot = Join-Path $env:LOCALAPPDATA 'Mizar'
}
if ($env:MIZAR_STATE_ROOT) {
    if (-not [System.IO.Path]::IsPathRooted($env:MIZAR_STATE_ROOT)) { throw '运行数据目录必须是绝对路径' }
    $script:StateRoot = [System.IO.Path]::GetFullPath($env:MIZAR_STATE_ROOT)
}
$resourcePath = [System.IO.Path]::GetFullPath($script:BundleRoot).TrimEnd('\')
$statePath = [System.IO.Path]::GetFullPath($script:StateRoot).TrimEnd('\')
if ($statePath -eq $resourcePath -or $statePath.StartsWith($resourcePath + '\', [System.StringComparison]::OrdinalIgnoreCase)) { throw '运行数据目录不能位于程序资源目录内' }
$script:QualificationStateRoot = Join-Path $script:StateRoot 'qualification'
$script:InstallStatePath = Join-Path $script:QualificationStateRoot 'install.json'
$script:RunStatePath = Join-Path $script:QualificationStateRoot 'run.json'


function Clear-Cs2OperationError {
    $path = Join-Path $script:StateRoot 'data\cs2-last-error.json'
    if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $parent = Split-Path -Parent $Path
    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Content, [System.Text.UTF8Encoding]::new($false))
}

# Hash through the same .NET primitive the installer already uses so restore
# does not depend on module autoloading.
function Get-Sha256Fingerprint {
    param([Parameter(Mandatory = $true)][string]$Path)
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $hasher = [System.Security.Cryptography.SHA256]::Create()
        try { $bytes = $hasher.ComputeHash($stream) } finally { $hasher.Dispose() }
    } finally { $stream.Dispose() }
    return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Read-JsonFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "缺少 JSON 文件：$Path" }
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Write-JsonFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Value
    )
    Write-Utf8NoBom -Path $Path -Content (($Value | ConvertTo-Json -Depth 20) + [Environment]::NewLine)
}

function New-QualificationToken {
    $bytes = [byte[]]::new(32)
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Read-InstallState {
    return Read-JsonFile -Path $script:InstallStatePath
}

function Read-RunState {
    return Read-JsonFile -Path $script:RunStatePath
}

function Get-GsiEndpointConflicts {
    param(
        [Parameter(Mandatory = $true)][string]$CfgDirectory,
        [Parameter(Mandatory = $true)][string]$CanonicalCfgPath
    )
    $uriPattern = '(?im)^\s*"uri"\s+"https?://(?:127\.0\.0\.1|localhost):3000(?:[/?#"]|$)'
    $canonicalFullPath = $null
    try { $canonicalFullPath = [System.IO.Path]::GetFullPath($CanonicalCfgPath) } catch { }
    $conflicts = @()
    foreach ($file in @(Get-ChildItem -LiteralPath $CfgDirectory -Filter 'gamestate_integration_*.cfg' -File -ErrorAction Stop)) {
        $fileFullPath = $null
        try { $fileFullPath = [System.IO.Path]::GetFullPath($file.FullName) } catch { }
        if ($null -ne $canonicalFullPath -and [string]::Equals($fileFullPath, $canonicalFullPath, [System.StringComparison]::OrdinalIgnoreCase)) {
            continue
        }
        try {
            $contents = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8
            if ([regex]::IsMatch($contents, $uriPattern)) { $conflicts += $file.FullName }
        } catch { throw }
    }
    return @($conflicts)
}

function Write-GsiEndpointConflictWarning {
    param(
        [Parameter(Mandatory = $true)][string]$CfgDirectory,
        [Parameter(Mandatory = $true)][string]$CanonicalCfgPath
    )
    $conflicts = @(Get-GsiEndpointConflicts -CfgDirectory $CfgDirectory -CanonicalCfgPath $CanonicalCfgPath)
    if ($conflicts.Count -gt 0) {
        Write-Warning ('GSI 配置冲突：其他配置也指向 127.0.0.1:3000：' + ($conflicts -join '; '))
    }
    return @($conflicts)
}

# Keep backups outside CS2's cfg directory. Persist the journal before removing
# any sender, so retry/restore can recover even if the process stops halfway.
function Read-GsiConflictJournal {
    param([string]$CfgDirectory)
    $journalPath = Join-Path $script:QualificationStateRoot 'conflicts.json'
    if (-not (Test-Path -LiteralPath $journalPath -PathType Leaf)) { return @() }
    $journal = Read-JsonFile $journalPath
    if ([System.IO.Path]::GetFullPath([string]$journal.cfgDirectory) -ine [System.IO.Path]::GetFullPath($CfgDirectory)) { throw 'GSI 备份属于另一份安装，请先恢复原配置' }
    $entries = @($journal.entries)
    foreach ($entry in $entries) {
        $original = [System.IO.Path]::GetFullPath([string]$entry.originalPath)
        $backup = [System.IO.Path]::GetFullPath([string]$entry.backupPath)
        if ((Split-Path -Parent $original) -ine [System.IO.Path]::GetFullPath($CfgDirectory) -or
            (Split-Path -Leaf $original) -notlike 'gamestate_integration_*.cfg' -or
            (Split-Path -Leaf $original) -ieq 'gamestate_integration_mizar.cfg' -or
            (Split-Path -Parent $backup) -ine [System.IO.Path]::GetFullPath((Join-Path $script:QualificationStateRoot 'conflict-backups')) -or
            [string]$entry.fingerprint -notmatch '^[a-fA-F0-9]{64}$' -or
            -not (Test-Path -LiteralPath $backup -PathType Leaf) -or
            (Get-FileHash -LiteralPath $backup -Algorithm SHA256).Hash -ine [string]$entry.fingerprint) { throw 'GSI 冲突备份无法验证，已保留文件与记录' }
        if ((Test-Path -LiteralPath $original) -and
            (-not (Test-Path -LiteralPath $original -PathType Leaf) -or
            (Get-FileHash -LiteralPath $original -Algorithm SHA256).Hash -ine [string]$entry.fingerprint)) { throw '原路径出现了新配置，已保留新文件和备份' }
    }
    return $entries
}

function Suspend-GsiEndpointConflicts {
    param([string]$CfgDirectory, [string]$CanonicalCfgPath)
    $entries = @(Read-GsiConflictJournal -CfgDirectory $CfgDirectory)
    $conflicts = @(Get-GsiEndpointConflicts -CfgDirectory $CfgDirectory -CanonicalCfgPath $CanonicalCfgPath)
    foreach ($path in $conflicts) {
        if (@($entries | Where-Object { $_.originalPath -ieq $path }).Count -gt 0) { continue }
        $backupPath = Join-Path (Join-Path $script:QualificationStateRoot 'conflict-backups') ([Guid]::NewGuid().ToString('N') + '.original')
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $backupPath) | Out-Null
        Copy-Item -LiteralPath $path -Destination $backupPath
        $fingerprint = (Get-FileHash -LiteralPath $backupPath -Algorithm SHA256).Hash
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $fingerprint) { throw '配置在备份期间发生变化，请重试' }
        $entries += [pscustomobject]@{ originalPath = $path; backupPath = $backupPath; fingerprint = $fingerprint }
        $journalPath = Join-Path $script:QualificationStateRoot 'conflicts.json'
        $pendingPath = $journalPath + '.pending'
        Write-JsonFile -Path $pendingPath -Value @{ cfgDirectory = $CfgDirectory; entries = $entries }
        if (Test-Path -LiteralPath $journalPath -PathType Leaf) {
            [System.IO.File]::Replace($pendingPath, $journalPath, [NullString]::Value)
        } else { [System.IO.File]::Move($pendingPath, $journalPath) }
    }
    # Revalidate all copies and original paths before changing loaded senders.
    $entries = @(Read-GsiConflictJournal -CfgDirectory $CfgDirectory)
    foreach ($entry in $entries) {
        if (Test-Path -LiteralPath $entry.originalPath -PathType Leaf) { Remove-Item -LiteralPath $entry.originalPath }
    }
    if ($conflicts.Count -gt 0) { Write-Output ('GSI 配置冲突已自动备份并停用：' + $conflicts.Count + ' 个；恢复原 GSI 配置可撤销。') }
}

function Restore-GsiEndpointConflicts {
    param([string]$CfgDirectory, [switch]$PreserveMissingDirectory)
    $entries = @(Read-GsiConflictJournal -CfgDirectory $CfgDirectory)
    $preserve = $PreserveMissingDirectory -and -not (Test-Path -LiteralPath $CfgDirectory)
    foreach ($entry in $entries) {
        if ($preserve) {
            $preservedDirectory = Join-Path $script:StateRoot 'data\gsi-preserved-originals'
            New-Item -ItemType Directory -Force -Path $preservedDirectory | Out-Null
            $preservedPath = Join-Path $preservedDirectory (([Guid]::NewGuid().ToString('N')) + '-' + (Split-Path -Leaf $entry.originalPath))
            [System.IO.File]::Copy([string]$entry.backupPath, $preservedPath, $false)
            if ((Get-Sha256Fingerprint -Path $preservedPath) -ine [string]$entry.fingerprint) { throw 'GSI 冲突配置保留失败，已保留原备份与记录' }
            Write-Utf8NoBom -Path ($preservedPath + '.source.txt') -Content ([string]$entry.originalPath)
            Write-Output "旧目录的 GSI 冲突配置已保留：$preservedPath"
        } elseif (-not (Test-Path -LiteralPath $entry.originalPath)) {
            # Never overwrite a file recreated by another application.
            [System.IO.File]::Copy([string]$entry.backupPath, [string]$entry.originalPath, $false)
        }
    }
    $journalPath = Join-Path $script:QualificationStateRoot 'conflicts.json'
    if (Test-Path -LiteralPath $journalPath -PathType Leaf) {
        $null = @(Read-GsiConflictJournal -CfgDirectory $CfgDirectory)
        if (-not $preserve) {
            foreach ($entry in $entries) {
                if (-not (Test-Path -LiteralPath $entry.originalPath -PathType Leaf)) { throw 'GSI 冲突配置尚未恢复，已保留备份与记录' }
            }
        }
        Remove-Item -LiteralPath $journalPath -Force
        $backupDirectory = Join-Path $script:QualificationStateRoot 'conflict-backups'
        if (Test-Path -LiteralPath $backupDirectory) { Remove-Item -LiteralPath $backupDirectory -Recurse -Force }
    }
}

function Invoke-QualificationApi {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('GET', 'POST')][string]$Method,
        [Parameter(Mandatory = $true)][string]$Path,
        $Body
    )
    $state = Read-RunState
    $headers = @{ 'x-qualification-token' = [string]$state.controlToken }
    $request = @{
        Method = $Method
        Uri = "http://127.0.0.1:3000$Path"
        Headers = $headers
        ErrorAction = 'Stop'
    }
    if ($null -ne $Body) {
        $request.ContentType = 'application/json'
        $request.Body = ($Body | ConvertTo-Json -Depth 10 -Compress)
    } elseif ($Method -eq 'POST') {
        $request.ContentType = 'application/json'
        $request.Body = '{}'
    }
    return Invoke-RestMethod @request
}

function Test-ProcessRunning {
    param([Parameter(Mandatory = $true)][int]$ProcessId)
    try {
        $process = Get-Process -Id $ProcessId -ErrorAction Stop
        return -not $process.HasExited
    } catch {
        return $false
    }
}

function Restore-InstalledGsiConfig {
    param($State)
    if ($null -eq $State -or [string]::IsNullOrWhiteSpace([string]$State.cfgPath)) { return $true }
    $cfgPath = [string]$State.cfgPath
    if (-not (Test-Path -LiteralPath $cfgPath)) {
        if ([bool]$State.hadExistingConfig) {
            Write-Warning "目标 GSI 配置已缺失，已保留原始备份：$($State.backupPath)"
            return $false
        }
        return $true
    }
    if (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) {
        Write-Warning "当前 GSI 配置路径不是有效文件，已保留现有路径与原始备份：$cfgPath"
        return $false
    }
    $expectedFingerprint = if ($State.PSObject.Properties.Name -contains 'cfgFingerprint') { [string]$State.cfgFingerprint } else { '' }
    if ($expectedFingerprint -notmatch '^[a-fA-F0-9]{64}$') {
        Write-Warning "缺少可信的 GSI 配置指纹，已保留当前文件与原始备份：$cfgPath"
        return $false
    }
    $actualFingerprint = Get-Sha256Fingerprint -Path $cfgPath
    if ($actualFingerprint -ine $expectedFingerprint) {
        Write-Warning "当前 GSI 配置已被外部修改，已保留当前文件与原始备份：$cfgPath"
        return $false
    }
    if ([bool]$State.hadExistingConfig) {
        if ($null -eq $State.backupPath -or -not (Test-Path -LiteralPath $State.backupPath -PathType Leaf)) {
            throw "无法恢复原 GSI 配置：备份文件不存在"
        }
        Copy-Item -LiteralPath $State.backupPath -Destination $cfgPath -Force
    } else {
        Remove-Item -LiteralPath $cfgPath -Force
    }
    if ($null -ne $State.backupPath -and (Test-Path -LiteralPath $State.backupPath -PathType Leaf)) {
        Remove-Item -LiteralPath $State.backupPath -Force
    }
    return $true
}
