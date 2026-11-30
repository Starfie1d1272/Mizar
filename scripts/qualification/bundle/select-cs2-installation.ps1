param([Parameter(Mandatory = $true)][string]$Cs2Root, [switch]$Product)
. (Join-Path $PSScriptRoot 'common.ps1')
trap { Write-Cs2OperationFailure -Failure $_ -Stage 'selection'; exit 1 }
. (Join-Path $PSScriptRoot 'gsi-discovery.ps1')
$installation = Resolve-Cs2Input $Cs2Root
Save-Cs2Selection -Root $installation.root
Clear-Cs2OperationError
