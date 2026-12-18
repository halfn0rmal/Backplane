@echo off
REM Runs the hub in a Windows Terminal tab. Called by start-team.ps1.
cd /d "%~dp0.."
node server\index.js
REM Keep the tab open so an error can be read.
pause
