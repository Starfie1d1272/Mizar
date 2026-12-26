$productRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$launcher = Start-Process -FilePath (Join-Path $productRoot 'Mizar.exe') -Wait -PassThru
exit $launcher.ExitCode
