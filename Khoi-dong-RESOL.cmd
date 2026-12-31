@echo off
setlocal
cd /d "%~dp0"
python -B -X utf8 server\server.py
if errorlevel 1 pause
