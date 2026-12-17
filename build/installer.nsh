; 火影忍者Online 启动器 · 卸载钩子
;
; 背景：electron-builder 的 NSIS 卸载器默认不删 %APPDATA% 下的用户数据，
;       而 captures/ 每次抓包都会新增一个 netlog（单个可达数百 MB）。
;
; 策略：
;   1. 可再生成的大缓存（抓包 / 分区 / 各类 Cache）—— 无条件删除；
;   2. 账号与设置（accounts.json / config.json）—— 弹框询问，用户选「否」就保留；
;   3. 静默卸载（/S）不弹框，保留账号与设置（最安全）。
;
; 注意：这里显式写死目录名 naruto-online-launcher（= package.json 的 name，
;       也是 Electron 默认 userData 目录名），不依赖 electron-builder 的推导。

; 安装/覆盖安装时：发现旧启动器在运行就主动结束，不弹「请先关闭程序」的确认框。
; 旧进程被强杀会留下 run-state.json，新版启动时只静默清理（见 main.js checkAbnormalExit）。
!macro customCheckAppRunning
  DetailPrint `Closing running "${PRODUCT_NAME}"...`
  nsExec::Exec `taskkill /im "${APP_EXECUTABLE_FILENAME}"`
  Sleep 500
  nsExec::Exec `taskkill /f /im "${APP_EXECUTABLE_FILENAME}"`
  Sleep 300
!macroend

!macro customUnInstall
  ; ① 可再生成的大文件 / 缓存：无条件删除
  RMDir /r "$APPDATA\naruto-online-launcher\captures"
  RMDir /r "$APPDATA\naruto-online-launcher\Partitions"
  RMDir /r "$APPDATA\naruto-online-launcher\Cache"
  RMDir /r "$APPDATA\naruto-online-launcher\GPUCache"
  RMDir /r "$APPDATA\naruto-online-launcher\Code Cache"
  RMDir /r "$APPDATA\naruto-online-launcher\Dictionaries"
  RMDir /r "$APPDATA\naruto-online-launcher\blob_storage"
  RMDir /r "$APPDATA\naruto-online-launcher\Session Storage"
  RMDir /r "$APPDATA\naruto-online-launcher\Service Worker"
  RMDir /r "$APPDATA\naruto-online-launcher\shared_proto_db"
  Delete "$APPDATA\naruto-online-launcher\*.log"

  ; ② 账号 / 设置：问一次
  IfSilent naruto_keep_userdata
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除本地保存的账号与设置？$\r$\n$\r$\n选「否」会保留，方便以后重新安装继续使用。" IDNO naruto_keep_userdata
  RMDir /r "$APPDATA\naruto-online-launcher"

  naruto_keep_userdata:

  ; ④ 数据目录指针：卸载时一并清掉（不论后面是否删除旁边的数据目录、是否静默卸载）。
  ;    否则重装后还会指向旧的自定义目录（例如安装目录旁边的 NarutoOnlineLauncher-Data），
  ;    用户会以为「默认目录被改了」。新装/重装一律从 %APPDATA%\naruto-online-launcher 开始。
  DeleteRegKey HKCU "Software\NarutoOnlineLauncher"
  Delete "$APPDATA\naruto-online-launcher\data-dir.json"

  ; ③ 「安装目录旁边」的数据目录（设置里可切过去）：单独问一次，默认保留。
  ;    注意它在 $INSTDIR 外面，所以升级/覆盖安装不会碰它；只有卸载时才问。
  IfSilent naruto_skip_sibling
  IfFileExists "$INSTDIR\..\NarutoOnlineLauncher-Data\*.*" 0 naruto_skip_sibling
  MessageBox MB_YESNO|MB_ICONQUESTION "检测到安装目录旁边的数据目录：$\r$\n$INSTDIR\..\NarutoOnlineLauncher-Data$\r$\n$\r$\n是否一起删除？选「否」会保留（账号与缓存都还在）。" IDNO naruto_skip_sibling
  RMDir /r "$INSTDIR\..\NarutoOnlineLauncher-Data"

  naruto_skip_sibling:
!macroend


