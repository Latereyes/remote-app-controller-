<#
  Registra l'attività «RemoteAppController-SunshineStato»: all'avvio del PC, come SYSTEM, lancia
  sunshine-pulisci-stato.ps1 (toglie lo stato degli schermi di uno stream non chiuso, causa del 503 a TV spenta).
  Da PowerShell amministratore:
    powershell -ExecutionPolicy Bypass -File installa-sunshine-stato.ps1
  -Uninstall  toglie l'attività
#>
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$name = 'RemoteAppController-SunshineStato'

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Output 'Serve PowerShell come amministratore.'; exit 1 }

if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
if ($Uninstall) { Write-Output "Attività tolta: $name"; exit 0 }

$ps = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $ps -WorkingDirectory $here `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $here 'sunshine-pulisci-stato.ps1')`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
Write-Output "Registrata: $name (all'avvio del PC)"

Write-Output 'Fatto. Vale dal prossimo avvio del PC.'
