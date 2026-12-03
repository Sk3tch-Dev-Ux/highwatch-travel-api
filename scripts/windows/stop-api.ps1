# Copyright (c) 2026 Highwatch. Source-available, not open source: see LICENSE.
<#
.SYNOPSIS
Stops the Travel API: the scheduled task, then asks the API to stop, waits, and only then ends what is left. Start it
again with Start-ScheduledTask -TaskPath '\Highwatch\' -TaskName 'Highwatch Travel API'.

.DESCRIPTION
Game servers keep running while the API is stopped; travel just pauses until it is back. Run as Administrator.

1. The scheduled task and its run-api.ps1 wrapper stop first, or the wrapper would start the API again.
2. The API is asked to stop (POST /v1/shutdown on this machine, with the admin token from .env). It finishes the
   requests in hand and its write queue, closes MongoDB and exits.
3. After -WaitSeconds, a node process of this folder that is still running is ended by force. It is found by its
   command line (this folder's src\server.mjs) and stopped by its process id.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    # How long the API may take to finish what it is doing before it is ended by force.
    [int]$WaitSeconds = 20,
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$dotenv = Read-DotEnv (Join-Path $script:TravelRoot '.env')
if (-not $Port) { $Port = 6070; if ($dotenv['TRAVEL_PORT']) { $Port = [int]$dotenv['TRAVEL_PORT'] } }

$task = Get-ScheduledTask -TaskPath $script:ApiTaskPath -TaskName $script:ApiTaskName -ErrorAction SilentlyContinue
if ($task -and $task.State -eq 'Running') {
    if ($PSCmdlet.ShouldProcess($script:ApiTaskName, 'Stop scheduled task')) { Stop-ScheduledTask -TaskPath $script:ApiTaskPath -TaskName $script:ApiTaskName; Write-Host "Stopped the task $($script:ApiTaskName)." }
} elseif ($task) { Write-Host "The task $($script:ApiTaskName) is not running ($($task.State))." }
else { Write-Host "There is no task $($script:ApiTaskName)." }

foreach ($w in (Get-ApiWrapperProcess)) {
    if ($PSCmdlet.ShouldProcess("run-api.ps1 process $($w.ProcessId)", 'Stop')) { Stop-Process -Id $w.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host "Stopped run-api.ps1 (process $($w.ProcessId))." }
}

# Ask first. The answer is 202 and the API then stops on its own; anything else and it is ended by force below.
if (@(Get-ApiProcess).Count) {
    if ($PSCmdlet.ShouldProcess("the Travel API on port $Port", 'Ask it to stop and wait')) {
        $asked = Invoke-ApiStop -Port $Port -Token $dotenv['TRAVEL_ADMIN_TOKEN'] -BindHost $dotenv['TRAVEL_HOST']
        if ($asked.Status -eq 202) { Write-Host "Asked the API to stop. Waiting up to $WaitSeconds s for it to finish what it is doing." }
        else { Write-Host "The API did not take the stop request ($($asked.Status)). Waiting up to $WaitSeconds s, then ending it." }
        $deadline = (Get-Date).AddSeconds($WaitSeconds)
        while ((Get-Date) -lt $deadline -and @(Get-ApiProcess).Count) { Start-Sleep -Milliseconds 250 }
        if (-not @(Get-ApiProcess).Count) { Write-Host 'The API stopped by itself.' }
    }
}

for ($i = 0; $i -lt 10; $i++) {
    $left = @(Get-ApiProcess)
    if (-not $left.Count) { break }
    foreach ($p in $left) {
        if ($PSCmdlet.ShouldProcess("node process $($p.ProcessId)", 'End the Travel API by force')) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host "Ended the API process $($p.ProcessId) by force: it had not stopped by itself." }
    }
    if ($WhatIfPreference) { break }
    Start-Sleep -Milliseconds 500
}
if (-not $WhatIfPreference -and @(Get-ApiProcess).Count) { throw 'The API process is still running. Run stop-api.ps1 again as Administrator.' }
