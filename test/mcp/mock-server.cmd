@echo off
rem The mock server behind a .cmd file, as npx servers are started on Windows. Arguments pass through.
node "%~dp0helpers\mock-server.mjs" %*
