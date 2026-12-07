@echo off
rem Opens or reuses the ADB tunnel, then prints the adb.exe command to use.
rem A PowerShell 7 parent leaves a module path that Windows PowerShell cannot use.
setlocal
set "PSModulePath="
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0connect.ps1"
exit /b %ERRORLEVEL%
