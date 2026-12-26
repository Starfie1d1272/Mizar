$productRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$launcher = Start-Process -FilePath (Join-Path $productRoot 'Mizar.exe') -ArgumentList '--stop' -Wait -PassThru
exit $launcher.ExitCode
