@echo off
rem Lets PowerShell/cmd run atvps (the real script is bash; Git Bash runs it).
set "ATBASH=%CLAUDE_CODE_GIT_BASH_PATH%"
if "%ATBASH%"=="" set "ATBASH=C:\Program Files\Git\bin\bash.exe"
"%ATBASH%" "%~dp0atvps" %*
