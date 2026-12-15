@echo off
REM Starts the hub and all agents. Bypasses the script execution policy for this run only.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-team.ps1" %*
