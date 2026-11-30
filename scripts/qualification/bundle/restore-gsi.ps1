param([switch]$Product)
. (Join-Path $PSScriptRoot 'common.ps1')
trap { Write-Cs2OperationFailure -Failure $_ -Stage 'restore'; exit 1 }
if (-not $Product -and @(Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue).Count -gt 0) { throw '请先停止本地制播服务再恢复 GSI 配置' }
if ($Product) {
    $script:QualificationStateRoot = Join-Path $script:StateRoot 'data\gsi-install'
    $script:InstallStatePath = Join-Path $script:QualificationStateRoot 'install.json'
}
$restored = $true
$state = $null
if (Test-Path -LiteralPath $script:InstallStatePath -PathType Leaf) {
    $state = Read-InstallState
    Restore-GsiEndpointConflicts -CfgDirectory (Split-Path -Parent ([string]$state.cfgPath))
    $restored = Restore-InstalledGsiConfig -State $state
} elseif (Test-Path -LiteralPath (Join-Path $script:QualificationStateRoot 'conflicts.json') -PathType Leaf) {
    $journal = Read-JsonFile (Join-Path $script:QualificationStateRoot 'conflicts.json')
    Restore-GsiEndpointConflicts -CfgDirectory ([string]$journal.cfgDirectory)
}
if ($restored -and $null -ne $state -and $state.PSObject.Properties.Name -contains 'previousBackupPath' -and $state.previousBackupPath -and (Test-Path -LiteralPath $state.previousBackupPath -PathType Leaf)) {
    $restored = $false
    Write-Warning "旧目录的原始 GSI 备份仍保存在：$($state.previousBackupPath)"
}
if ($restored) {
    if (Test-Path -LiteralPath $script:QualificationStateRoot) {
        Remove-Item -LiteralPath $script:QualificationStateRoot -Recurse -Force
    }
    Write-Output '原 GSI 配置已恢复。'
} else {
    foreach ($independent in @('conflicts.json', 'conflict-backups')) {
        $independentPath = Join-Path $script:QualificationStateRoot $independent
        if (Test-Path -LiteralPath $independentPath) {
            Remove-Item -LiteralPath $independentPath -Recurse -Force
        }
    }
    Write-Output '目标 GSI 配置已缺失、被外部修改或无法验证所有权，已保留原始备份；其余冲突配置已恢复。'
}

Clear-Cs2OperationError
