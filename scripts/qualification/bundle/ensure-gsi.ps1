param([switch]$Product, [string]$Cs2Root)
$arguments = @{}
if ($Cs2Root) { $arguments.Cs2Root = $Cs2Root }
& (Join-Path $PSScriptRoot 'install-gsi.ps1') @arguments -Product:$Product -Automatic
exit $LASTEXITCODE
