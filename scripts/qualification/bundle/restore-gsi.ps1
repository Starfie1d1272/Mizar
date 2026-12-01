param([switch]$Product)
. (Join-Path $PSScriptRoot 'common.ps1')
trap { Write-Cs2OperationFailure -Failure $_ -Stage 'restore'; exit 1 }

$restored = $true
if (Test-Path -LiteralPath $script:InstallStatePath -PathType Leaf) {
    $state = Read-InstallState
    Restore-GsiEndpointConflicts -CfgDirectory (Split-Path -Parent ([string]$state.cfgPath))
    $restored = Restore-InstalledGsiConfig -State $state
} elseif (Test-Path -LiteralPath (Join-Path $script:GsiInstallStateRoot 'conflicts.json') -PathType Leaf) {
    $journal = Read-JsonFile (Join-Path $script:GsiInstallStateRoot 'conflicts.json')
    Restore-GsiEndpointConflicts -CfgDirectory ([string]$journal.cfgDirectory)
}
if ($restored) {
    if (Test-Path -LiteralPath $script:GsiInstallStateRoot) {
        Remove-Item -LiteralPath $script:GsiInstallStateRoot -Recurse -Force
    }
    Write-Output '原 GSI 配置已恢复。'
} else {
    Write-Output '目标 GSI 配置已缺失、被外部修改或无法验证所有权，已保留原始备份；其余冲突配置已恢复。'
}

Clear-Cs2OperationError
