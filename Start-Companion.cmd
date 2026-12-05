@echo off
cd /d "%~dp0"
node --env-file=.env.local --env-file-if-exists=.env.motion.local server/index.mjs
pause
