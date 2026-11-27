# Read-only OS-level baseline for the OpenFork Dev Electron NodeService on Windows.
# No command line, paths, credentials, prompt text, or environment values are emitted.
param(
  [ValidateRange(1, 100)][int]$Samples = 6,
  [ValidateRange(1, 300)][int]$IntervalSeconds = 5
)

for ($sample = 0; $sample -lt $Samples; $sample++) {
  $at = (Get-Date).ToUniversalTime().ToString("o")
  $utilities = @(
    Get-CimInstance Win32_Process -Filter "Name = 'OpenFork Dev.exe'" |
      Where-Object {
        $_.CommandLine -match '--type=utility' -and
        $_.CommandLine -match 'node\.mojom\.NodeService'
      }
  )
  if ($utilities.Count -eq 0) {
    [pscustomobject]@{
      timeUtc = $at
      status = "not-found"
    } | ConvertTo-Json -Compress
  }
  foreach ($p in $utilities) {
    [pscustomobject]@{
      timeUtc = $at
      status = "sample"
      role = "openfork-dev-node-service"
      pid = [int]$p.ProcessId
      parentPid = [int]$p.ParentProcessId
      rssBytes = [int64]$p.WorkingSetSize
      privateBytes = [int64]$p.PrivatePageCount
      userCpu100ns = [int64]$p.UserModeTime
      kernelCpu100ns = [int64]$p.KernelModeTime
    } | ConvertTo-Json -Compress
  }
  if ($sample -lt ($Samples - 1)) { Start-Sleep -Seconds $IntervalSeconds }
}
