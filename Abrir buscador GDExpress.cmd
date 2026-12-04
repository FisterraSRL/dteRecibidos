@echo off
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0servidor-gdexpress.ps1" -AbrirNavegador
if errorlevel 1 pause
