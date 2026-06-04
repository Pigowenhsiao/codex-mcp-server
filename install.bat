@echo off
rem ─────────────────────────────────────────────────────────────────────────────
rem  codex-mcp-server/install.bat
rem
rem  用途：在新電腦上安裝 codex-mcp-server 並注册到 pi / Codex 設定。
rem
rem  前置需求：
rem    - Node.js 18+ 已安裝且在 PATH
rem    - Codex CLI 已安裝（codex.cmd 或 codex.exe）
rem    - pi 或 Codex 設定所在位置（由使用者指定，或自動偵測）
rem
rem  使用方式（CMD 或 PowerShell）：
rem    .\install.bat [codex_cli_path] [pi_settings_path]
rem
rem  範例：
rem    .\install.bat
rem    .\install.bat "C:\Tools\codex.cmd" "C:\Users\me\.pi\agent\settings.json"
rem ─────────────────────────────────────────────────────────────────────────────
setlocal enabledelayedexpansion

set "SCRIPT_DIR=%~dp0"
set "SERVER_DIR=%SCRIPT_DIR%"

rem ── 解析引數 ──────────────────────────────────────────────────────────────
set "CODEX_BIN=%~1"
set "PI_SETTINGS=%~2"

rem ── 1. 確認 Node.js ───────────────────────────────────────────────────────
node --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js 未安裝或不在 PATH。請先安裝 Node.js 18+。
    exit /b 1
)
echo [OK] Node.js: 
node --version

rem ── 2. 安裝 npm 依賴 ───────────────────────────────────────────────────────
echo.
echo [1/4] 安裝 npm 依賴...
cd /d "%SERVER_DIR%"
if exist node_modules (
    echo [SKIP] node_modules 已存在，略過 npm install
) else (
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install 失敗，請檢查網路或 node_modules 權限。
        exit /b 1
    )
    echo [OK] npm install 完成
)

rem ── 3. 自動偵測 Codex CLI（若未傳入）──────────────────────────────────────
if not defined CODEX_BIN (
    where codex >nul 2>&1
    if not errorlevel 1 (
        for /f "delims=" %%i in ('where codex') do set "CODEX_BIN=%%i"
    ) else (
        where codex.cmd >nul 2>&1
        if not errorlevel 1 (
            for /f "delims=" %%i in ('where codex.cmd') do set "CODEX_BIN=%%i"
        )
    )
)

if not defined CODEX_BIN (
    echo.
    echo [WARN] 無法自動找到 Codex CLI，請手動確認並編輯 index.js 中的 CODEX_BIN。
    echo        或在下方提示時輸入路徑，例如：C:\Users\YOUR_NAME\.codex\tools\npm-global\codex.cmd
    set /p CODEX_BIN="  手動輸入 Codex CLI 路徑（直接 Enter 略過）: "
    if not defined CODEX_BIN (
        echo [SKIP] 略過。稍後請手動編輯 index.js 中的 CODEX_BIN。
        set "NEEDS_CODEX_EDIT=1"
    )
) else (
    echo [OK] 找到 Codex: !CODEX_BIN!
)

rem ── 4. 將 CODEX_BIN 寫入 index.js ────────────────────────────────────────
if defined CODEX_BIN (
    echo.
    echo [2/4] 更新 index.js 中的 CODEX_BIN...
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
        "$f='%SERVER_DIR%\index.js'; $c=Get-Content $f -Raw; " ^
        "$c=$c -replace '(?<=const CODEX_BIN = \")[^\"]*','!CODEX_BIN!'; " _
        "Set-Content -Path $f -Value $c -NoNewline -Encoding UTF8"
    echo [OK] CODEX_BIN 已更新
)

rem ── 5. 偵測或要求 pi settings.json ────────────────────────────────────────
if not defined PI_SETTINGS (
    set "PI_SETTINGS=%USERPROFILE%\.pi\agent\settings.json"
)
if exist "%PI_SETTINGS%" (
    echo [OK] 找到現有設定檔: !PI_SETTINGS!
) else (
    echo.
    echo [WARN] 找不到 pi settings.json，將建立新檔。
)

rem ── 6. 將 MCP server 注册寫入 settings.json ───────────────────────────────
echo.
echo [3/4] 更新 pi settings.json...

rem 先備份
if exist "%PI_SETTINGS%" (
    copy /Y "%PI_SETTINGS%" "%PI_SETTINGS%.bak" >nul
    echo [OK] 備份已建立: !PI_SETTINGS!.bak
)

rem 使用 PowerShell 做 JSON merge
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "$f='%PI_SETTINGS%'; " ^
    "$d=@{mcpServers=@{codex=@{command='node'; args=@('%SERVER_DIR%\index.js')}}}; " ^
    "if (Test-Path $f) { " _
    "  $j=Get-Content $f -Raw | ConvertFrom-Json; " _
    "  if (-not $j.mcpServers) { Add-Member -InputObject $j -NotePropertyName 'mcpServers' -NotePropertyValue ([ordered]@{}) -Force }; " _
    "  if (-not $j.mcpServers.codex) { $j.mcpServers | Add-Member -NotePropertyName 'codex' -NotePropertyValue $d.mcpServers.codex -Force }; " _
    "  $j | ConvertTo-Json -Depth 10 | Set-Content -Path $f -Encoding UTF8 " ^
    "} else { " ^
    "  $d | ConvertTo-Json -Depth 10 | Set-Content -Path $f -Encoding UTF8 " ^
    "}"
echo [OK] settings.json 已更新

rem ── 7. 驗證 ───────────────────────────────────────────────────────────────
echo.
echo [4/4] 驗證 server 可載入...
cd /d "%SERVER_DIR%"
node -e "require('./index.js'); console.log('[OK] index.js 可正常 require');" 2>nul
if errorlevel 1 (
    echo [WARN] 初步驗證失敗（這可能是正常的，因為 MCP server 預期透過 stdio 啟動）。
    echo        建議稍後重啟 pi 驗證工具清單是否出現 codex_* 工具。
) else (
    echo [OK] 安裝完成！
)

echo.
echo ═══════════════════════════════════════════════════════════════════════
echo  安裝完成摘要
echo ═══════════════════════════════════════════════════════════════════════
if defined CODEX_BIN (
    echo  Codex CLI : !CODEX_BIN!
) else (
    echo  Codex CLI : 未設定（請手動編輯 index.js 中的 CODEX_BIN）
)
echo  MCP Server  : %SERVER_DIR%\index.js
echo  pi settings : !PI_SETTINGS!
echo.
echo  下一步：重啟 pi（ 或在 pi 中執行 /reload ），確認 8 個 codex_* 工具出現。
if defined NEEDS_CODEX_EDIT (
    echo.
    echo  [重要] 請手動編輯 index.js，將 CODEX_BIN 改為正確路徑後重啟 pi。
)
echo ═══════════════════════════════════════════════════════════════════════
pause