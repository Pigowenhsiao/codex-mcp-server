@echo off
rem ─────────────────────────────────────────────────────────────────────────────
rem  setup-git.bat — 初始化 Git repo 並 Push 到遠端
rem
rem  使用方式（CMD 或 PowerShell）：
rem    .\setup-git.bat [remote_url]
rem
rem  範例：
rem    .\setup-git.bat
rem    .\setup-git.bat "https://github.com/YOUR_USER/codex-mcp-server.git"
rem ─────────────────────────────────────────────────────────────────────────────
setlocal

set "SCRIPT_DIR=%~dp0"
set "REPO_DIR=%SCRIPT_DIR%"
set "REMOTE_URL=%~1"

cd /d "%REPO_DIR%"

rem ── 檢查是否已是 Git repo ────────────────────────────────────────────────
if exist ".git" (
    echo [INFO] 已是 Git repo，跳過 git init。
) else (
    echo [1/4] 初始化 Git repo...
    git init
    echo [OK] git init 完成
)

rem ── 2. 設定遠端 ─────────────────────────────────────────────────────────
if defined REMOTE_URL (
    echo.
    echo [2/4] 設定遠端 origin: %REMOTE_URL%
    git remote remove origin >nul 2>&1
    git remote add origin "%REMOTE_URL%"
    echo [OK] 遠端已設定
) else (
    echo.
    echo [2/4] 檢查現有遠端...
    git remote -v
)

rem ── 3. 建立 .gitignore（排除 node_modules）────────────────────────────────
if not exist ".gitignore" (
    echo.
    echo [3/4] 建立 .gitignore...
    (
        echo node_modules/
        echo .DS_Store
        echo Thumbs.db
        echo *.log
        echo *.bak
    ) > .gitignore
    echo [OK] .gitignore 已建立
) else (
    echo [SKIP] .gitignore 已存在
)

rem ── 4. 第一次 Push ───────────────────────────────────────────────────────
echo.
echo [4/4] 檢查 Git 狀態...
git status --short

echo.
echo ═══════════════════════════════════════════════════════════════════════
echo  若尚未 Commit，請手動執行：
echo.
echo    git add .
echo    git commit -m "Initial commit: codex-mcp-server"
echo    git push -u origin master
echo.
echo  若已有遠端，的直接：
echo    git push -u origin master
echo ═══════════════════════════════════════════════════════════════════════
pause