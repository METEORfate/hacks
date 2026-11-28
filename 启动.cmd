@echo off
cd /d "%~dp0"
if not exist node_modules (
  echo 正在安装依赖...
  call npm install
)
start "" http://127.0.0.1:5173
node server.js
