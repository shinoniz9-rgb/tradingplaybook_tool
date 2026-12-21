@echo off
title Push Trading Playbook len GitHub
cd /d "%~dp0"
echo ======================================================
echo    DANG KIEM TRA VA PUSH CODE LEN GITHUB...
echo ======================================================
git status -sb
echo.
git push -u origin main
if %errorlevel% equ 0 (
    echo.
    echo ======================================================
    echo  [THANH CONG] Da day ma nguon len GitHub thanh cong!
    echo ======================================================
) else (
    echo.
    echo ======================================================
    echo  [CHU Y] Khong the push len GitHub.
    echo  Hay kiem tra ket noi mang, quyen dang nhap hoac URL remote.
    echo ======================================================
)
pause
