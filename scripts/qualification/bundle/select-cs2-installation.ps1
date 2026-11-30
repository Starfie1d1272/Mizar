param([Parameter(Mandatory = $true)][string]$Cs2Root, [switch]$Product)
. (Join-Path $PSScriptRoot 'common.ps1')
trap { Write-Cs2OperationFailure -Failure $_ -Stage 'selection'; exit 1 }
. (Join-Path $PSScriptRoot 'gsi-discovery.ps1')
$installation = Resolve-Cs2Input $Cs2Root
$journalPath = Join-Path $script:StateRoot 'data\gsi-install\conflicts.json'
if (Test-Path -LiteralPath $journalPath -PathType Leaf) {
    try { $journal = Read-JsonFile $journalPath } catch { Stop-Cs2Discovery 'record-unreadable' -Cause $_.Exception }
    if ([string]$journal.cfgDirectory -ine $installation.cfg) { Stop-Cs2Discovery 'restore-before-selection' }
}
Save-Cs2Selection -Root $installation.root
Clear-Cs2OperationError
