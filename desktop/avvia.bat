@echo off
rem PC Remoto senza il .exe: serve Node.js 22 installato su questo PC
cd /d "%~dp0"
node pc-remoto.cjs %*
if errorlevel 1 pause
