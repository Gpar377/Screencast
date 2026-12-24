@echo off
REM Double-click to start. Drag a movie folder onto this file to enable Direct play.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org && pause && exit /b 1)
if "%~1"=="" (node server.js) else (node server.js --dir "%~1")
pause
