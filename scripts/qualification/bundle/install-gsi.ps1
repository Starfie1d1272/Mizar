param([string]$Cs2Root, [switch]$Product, [switch]$Automatic)
. (Join-Path $PSScriptRoot 'common.ps1')
trap { Write-Cs2OperationFailure -Failure $_ -Stage 'install'; exit 1 }
. (Join-Path $PSScriptRoot 'gsi-discovery.ps1')
if (-not $Product -and @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue).Count -gt 0) { throw '请先停止本地制播服务，再安装或验证 GSI 配置' }
if ($Product) {
    $script:QualificationStateRoot = Join-Path $script:StateRoot 'data\gsi-install'
    $script:InstallStatePath = Join-Path $script:QualificationStateRoot 'install.json'
}
$LEGACY_GSI_CFG_NAME = 'gamestate_integration_rivalhub_broadcast.cfg'
$MIZAR_GSI_CFG_NAME = 'gamestate_integration_mizar.cfg'
$previousBackupPath = $null
$migrating = $false
$safeDirectory = Resolve-CfgDirectory -ExplicitRoot $Cs2Root
$safePath = Join-Path $safeDirectory $MIZAR_GSI_CFG_NAME
# Automatic preparation repairs only Mizar's canonical sender and leaves other senders alone.
if ($Automatic) {
    if (-not $Product) { throw 'Automatic configuration requires product mode' }
    if (@(Get-GsiEndpointConflicts -CfgDirectory $safeDirectory -CanonicalCfgPath $safePath).Count -gt 0) { Stop-Cs2Discovery 'endpoint-conflict' }
    if (Test-Path -LiteralPath (Join-Path $safeDirectory $LEGACY_GSI_CFG_NAME)) { Stop-Cs2Discovery 'gsi-file-changed' }
    if (Test-Path -LiteralPath $safePath) {
        $sender = Get-Item -LiteralPath $safePath -Force
        if ($sender.PSIsContainer -or ($sender.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Stop-Cs2Discovery 'gsi-file-changed'
        }
    }
}
if (Test-Path -LiteralPath $script:InstallStatePath -PathType Leaf) {
    try { $existing = Read-InstallState } catch { Stop-Cs2Discovery 'record-unreadable' -Cause $_.Exception }
    $existingCfgPath = [string]$existing.cfgPath
    $existingCfgName = Split-Path -Leaf $existingCfgPath
    if ($existingCfgName -ieq $LEGACY_GSI_CFG_NAME) {
        if (-not $Cs2Root -and $existingCfgPath) {
            $Cs2Root = Split-Path -Parent $existingCfgPath
        }
        if (Test-Path -LiteralPath $existingCfgPath -PathType Leaf) {
            Remove-Item -LiteralPath $existingCfgPath -Force
        }
        Remove-Item -LiteralPath $script:QualificationStateRoot -Recurse -Force
        Write-Output '已清理预发布 RivalHub Broadcast GSI 安装记录，继续安装 Mizar。'
    } else {
        if ($existingCfgName -ine $MIZAR_GSI_CFG_NAME) { Stop-Cs2Discovery 'record-unreadable' }
        if ($existingCfgPath -ine $safePath) {
            if (Test-Path -LiteralPath $existingCfgPath) {
                if (-not (Test-Path -LiteralPath $existingCfgPath -PathType Leaf) -or
                    (Get-Sha256Fingerprint -Path $existingCfgPath) -ine [string]$existing.cfgFingerprint) {
                    $selectionPath = Get-Cs2SelectionPath
                    $selectedPath = $null
                    if (Test-Path -LiteralPath $selectionPath -PathType Leaf) {
                        try { $selectedPath = Join-Path (Resolve-Cs2Input ([string](Read-JsonFile $selectionPath).root)).cfg $MIZAR_GSI_CFG_NAME } catch { }
                    }
                    if (-not $Cs2Root -and $selectedPath -ine $safePath) { throw '旧目录 GSI 配置已被外部修改；已保留该文件，请显式选择新 CS2 路径后安装。' }
                    Write-Warning '旧目录 GSI 配置已被外部修改，已保留该文件。'
                } else {
                    Restore-GsiEndpointConflicts -CfgDirectory (Split-Path -Parent $existingCfgPath)
                    if (-not (Restore-InstalledGsiConfig -State $existing)) { throw '无法安全恢复旧目录 GSI 配置。' }
                }
            }
            if ($existing.PSObject.Properties.Name -contains 'previousBackupPath' -and $existing.previousBackupPath) {
                $previousBackupPath = [string]$existing.previousBackupPath
            }
            if ([bool]$existing.hadExistingConfig -and $existing.backupPath -and (Test-Path -LiteralPath $existing.backupPath -PathType Leaf)) {
                if ($previousBackupPath) { throw '存在多个待处理的原始 GSI 备份，请先保存并处理旧备份。' }
                $previousBackupPath = [string]$existing.backupPath
            }
            $migrating = $true
            Write-Output '已核对旧 CS2 目录的安装记录，继续安装到新目录。'
        } else {
            if (-not (Test-Path -LiteralPath $existingCfgPath -PathType Leaf) -or
                (Get-FileHash -LiteralPath $existingCfgPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne [string]$existing.cfgFingerprint) {
                if (-not $Product -or $existingCfgName -ine $MIZAR_GSI_CFG_NAME) { Stop-Cs2Discovery 'gsi-file-changed' }
                # Repair owns only the recorded Mizar sender. Keep the original
                # restore contract and token; never compose destructive restore + install.
                if ($safePath -ine $existingCfgPath -or $existing.schemaVersion -ne 1 -or
                    [string]$existing.gsiToken -notmatch '^[a-f0-9]{64}$' -or
                    [string]$existing.cfgFingerprint -notmatch '^[a-f0-9]{64}$') { Stop-Cs2Discovery 'record-unreadable' }
                $tokenPath = Join-Path $script:StateRoot 'data\gsi-token.txt'
                if (-not (Test-Path -LiteralPath $tokenPath -PathType Leaf) -or
                    (Get-Content -LiteralPath $tokenPath -Raw -Encoding UTF8).Trim() -cne [string]$existing.gsiToken) { Stop-Cs2Discovery 'record-unreadable' }
                if ([bool]$existing.hadExistingConfig) {
                    $expectedBackup = if ($existing.PSObject.Properties.Name -contains 'previousBackupPath' -and $existing.previousBackupPath) { Join-Path $script:QualificationStateRoot "$MIZAR_GSI_CFG_NAME.new.original" } else { Join-Path $script:QualificationStateRoot "$MIZAR_GSI_CFG_NAME.original" }
                    if ([string]$existing.backupPath -ine $expectedBackup -or
                        -not (Test-Path -LiteralPath $expectedBackup -PathType Leaf)) { Stop-Cs2Discovery 'record-unreadable' }
                }
                # Archive outside gsi-install so a later explicit restore retains the
                # pre-repair user edits and record as well as the initial installation backup.
                $archive = Join-Path (Join-Path $script:StateRoot 'data\gsi-repairs') ([Guid]::NewGuid().ToString('N'))
                New-Item -ItemType Directory -Force -Path $archive | Out-Null
                Copy-Item -LiteralPath $script:InstallStatePath -Destination (Join-Path $archive 'install.json')
                $wasPresent = Test-Path -LiteralPath $existingCfgPath
                $beforeHash = $null
                if ($wasPresent) {
                    $beforeHash = (Get-FileHash -LiteralPath $existingCfgPath -Algorithm SHA256).Hash
                    $copy = Join-Path $archive "$MIZAR_GSI_CFG_NAME.before-repair"
                    Copy-Item -LiteralPath $existingCfgPath -Destination $copy
                    if ((Get-FileHash -LiteralPath $copy -Algorithm SHA256).Hash -ne $beforeHash) { throw 'GSI 修复备份校验失败，现有配置保留' }
                }
                $template = Get-Content -LiteralPath (Join-Path $script:BundleRoot 'config\gamestate_integration_mizar.cfg.template') -Raw -Encoding UTF8
                $materialized = $template.Replace('REPLACE_WITH_GSI_TOKEN', [string]$existing.gsiToken)
                $pendingCfg = $existingCfgPath + '.mizar-repair-' + [Guid]::NewGuid().ToString('N')
                $pendingRecord = $script:InstallStatePath + '.repair-pending'
                try {
                    Write-Utf8NoBom -Path $pendingCfg -Content $materialized
                    $existing.cfgFingerprint = (Get-FileHash -LiteralPath $pendingCfg -Algorithm SHA256).Hash.ToLowerInvariant()
                    Write-JsonFile -Path $pendingRecord -Value $existing
                    if ($wasPresent) {
                        if (-not (Test-Path -LiteralPath $existingCfgPath -PathType Leaf) -or
                            (Get-FileHash -LiteralPath $existingCfgPath -Algorithm SHA256).Hash -ne $beforeHash) { throw 'GSI 配置在修复期间发生变化，现有配置与备份保留' }
                        [IO.File]::Replace($pendingCfg, $existingCfgPath, [NullString]::Value)
                    } else { [IO.File]::Move($pendingCfg, $existingCfgPath) }
                    [IO.File]::Replace($pendingRecord, $script:InstallStatePath, [NullString]::Value)
                    if ((Get-FileHash -LiteralPath $existingCfgPath -Algorithm SHA256).Hash.ToLowerInvariant() -ne [string]$existing.cfgFingerprint) { throw 'GSI 修复后校验失败，修复备份已保留' }
                    Write-Output "Mizar GSI 已修复，修复前文件与安装记录保存在：$archive"
                } finally {
                    foreach ($pending in @($pendingCfg, $pendingRecord)) {
                        if (Test-Path -LiteralPath $pending -PathType Leaf) { Remove-Item -LiteralPath $pending -Force }
                    }
                }
            }
            if ($existingCfgName -ieq $MIZAR_GSI_CFG_NAME) {
                $existingCfgDirectory = Split-Path -Parent $existingCfgPath
                $legacyCfgPath = Join-Path $existingCfgDirectory $LEGACY_GSI_CFG_NAME
                if (Test-Path -LiteralPath $legacyCfgPath -PathType Leaf) {
                    Remove-Item -LiteralPath $legacyCfgPath -Force
                }
                if ($Product -and -not $Automatic) { Suspend-GsiEndpointConflicts -CfgDirectory $existingCfgDirectory -CanonicalCfgPath $existingCfgPath }
                Write-Output 'Mizar GSI 配置已安装且一致。'
                Clear-Cs2OperationError
                exit 0
            }
            Stop-Cs2Discovery 'record-unreadable'
        }
    }
}

$cfgDirectory = $safeDirectory
$cfgPath = Join-Path $cfgDirectory $MIZAR_GSI_CFG_NAME
$legacyCfgPath = Join-Path $cfgDirectory $LEGACY_GSI_CFG_NAME
New-Item -ItemType Directory -Force -Path $script:QualificationStateRoot | Out-Null
$backupPath = Join-Path $script:QualificationStateRoot "$MIZAR_GSI_CFG_NAME.original"
if ($previousBackupPath -and $backupPath -ieq $previousBackupPath) {
    $backupPath = Join-Path $script:QualificationStateRoot "$MIZAR_GSI_CFG_NAME.new.original"
}
$hadExisting = Test-Path -LiteralPath $cfgPath -PathType Leaf
$beforeFingerprint = $null
if ($hadExisting) {
    if (Test-Path -LiteralPath $backupPath) { throw '已有原始 GSI 备份，无法覆盖；请先保存并处理该备份。' }
    $beforeFingerprint = (Get-FileHash -LiteralPath $cfgPath -Algorithm SHA256).Hash
    if ($Automatic) {
        if (-not (Test-Path -LiteralPath $backupPath)) { [IO.File]::Copy($cfgPath, $backupPath) }
    }
    else { Copy-Item -LiteralPath $cfgPath -Destination $backupPath -Force }
    if ((Get-FileHash -LiteralPath $backupPath -Algorithm SHA256).Hash -ne $beforeFingerprint) {
        throw 'GSI 备份校验失败，现有配置保留'
    }
}
if (Test-Path -LiteralPath $legacyCfgPath -PathType Leaf) {
    Remove-Item -LiteralPath $legacyCfgPath -Force
}
if (Test-Path -LiteralPath $legacyCfgPath) { throw '旧 GSI 配置仍然存在' }
if ($Product -and -not $Automatic) { Suspend-GsiEndpointConflicts -CfgDirectory $cfgDirectory -CanonicalCfgPath $cfgPath }
else { Write-GsiEndpointConflictWarning -CfgDirectory $cfgDirectory -CanonicalCfgPath $cfgPath | Out-Null }

$token = New-QualificationToken
if ($Product) {
    $tokenPath = Join-Path $script:StateRoot 'data\gsi-token.txt'
    if (Test-Path -LiteralPath $tokenPath -PathType Leaf) {
        $token = (Get-Content -LiteralPath $tokenPath -Raw -Encoding UTF8).Trim()
        if ($token -notmatch '^[a-f0-9]{64}$') { throw '本地 GSI 令牌文件无效' }
    } else {
        $bytes = [byte[]]::new(32)
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
        $token = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
        Write-Utf8NoBom -Path $tokenPath -Content $token
    }
}
$templatePath = Join-Path $script:BundleRoot 'config\gamestate_integration_mizar.cfg.template'
$template = Get-Content -LiteralPath $templatePath -Raw -Encoding UTF8
$materialized = $template.Replace('REPLACE_WITH_GSI_TOKEN', $token)

$cs2RootForVersion = Split-Path (Split-Path (Split-Path $cfgDirectory -Parent) -Parent) -Parent
$cs2ExecutableCandidates = @(
    (Join-Path $cs2RootForVersion 'game\bin\win64\cs2.exe'),
    (Join-Path (Split-Path $cfgDirectory -Parent) 'bin\win64\cs2.exe')
)
$cs2ExecutableCandidates = @($cs2ExecutableCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -Unique)
$cs2Version = 'unknown'
if ($cs2ExecutableCandidates.Count -gt 0) {
    $reportedVersion = [string](Get-Item -LiteralPath $cs2ExecutableCandidates[0]).VersionInfo.ProductVersion
    if (-not [string]::IsNullOrWhiteSpace($reportedVersion)) { $cs2Version = $reportedVersion.Trim() }
}

$hasher = [System.Security.Cryptography.SHA256]::Create()
try { $fingerprint = [BitConverter]::ToString($hasher.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($materialized))).Replace('-', '').ToLowerInvariant() } finally { $hasher.Dispose() }
$state = [ordered]@{
    schemaVersion = 1
    cfgPath = $cfgPath
    backupPath = $(if ($hadExisting) { $backupPath } else { $null })
    previousBackupPath = $previousBackupPath
    hadExistingConfig = $hadExisting
    gsiToken = $token
    cs2Version = $cs2Version
    cfgFingerprint = $fingerprint
    installedAt = (Get-Date).ToUniversalTime().ToString('o')
}
# Record the original before touching the canonical sender; an interrupted write
# can then be undone by restore instead of losing the user's original config.
$pendingState = $script:InstallStatePath + '.pending-' + [Guid]::NewGuid().ToString('N')
$pendingCfg = $cfgPath + '.mizar-install-' + [Guid]::NewGuid().ToString('N')
try {
    Write-Utf8NoBom -Path $pendingCfg -Content $materialized
    Write-JsonFile -Path $pendingState -Value $state
    if ($migrating) { [IO.File]::Replace($pendingState, $script:InstallStatePath, [NullString]::Value) }
    else { [IO.File]::Move($pendingState, $script:InstallStatePath) }
    if ($hadExisting) {
        if ((Get-FileHash -LiteralPath $cfgPath -Algorithm SHA256).Hash -ne $beforeFingerprint) {
            throw 'GSI 配置在安装期间发生变化，现有配置与备份保留'
        }
        [IO.File]::Replace($pendingCfg, $cfgPath, [NullString]::Value)
    } else { [IO.File]::Move($pendingCfg, $cfgPath) }
} finally {
    if (Test-Path -LiteralPath $pendingCfg -PathType Leaf) { Remove-Item -LiteralPath $pendingCfg -Force }
    if (Test-Path -LiteralPath $pendingState -PathType Leaf) { Remove-Item -LiteralPath $pendingState -Force }
}

Write-Output "GSI 配置已安装：$cfgPath"
Write-Output "配置指纹（SHA-256）：$fingerprint"
Write-Output 'GSI 令牌仅保存在本地运行数据目录。'
if ($Product) { Write-Output '下一步：双击 Mizar.exe。' } else { Write-Output '下一步：执行 start.ps1。' }

Clear-Cs2OperationError
