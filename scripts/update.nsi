Unicode true
RequestExecutionLevel user
Name "墨刻 Studio ${VERSION} 更新"
OutFile "${OUTPUT}"
Icon "..\assets\icon.ico"
SetCompressor zlib
AutoCloseWindow true
ShowInstDetails nevershow
Page instfiles

Var Work
Var Target
Var Restart

Function .onInit
  ReadEnvStr $Work "MOKE_UPDATE_WORK"
  ReadEnvStr $Target "MOKE_UPDATE_TARGET"
  ReadEnvStr $Restart "MOKE_UPDATE_RESTART"
  ReadEnvStr $0 "MOKE_UPDATE_VERSION"
  StrCmp $0 "${VERSION}" 0 invalid
  StrCmp $Work "" invalid
  StrCmp $Target "" invalid
  IfFileExists "$Target\墨刻Studio.exe" 0 invalid
  IfFileExists "$Target\resources\app\package.json" 0 invalid
  IfFileExists "$Work\new" invalid
  IfFileExists "$Work\previous" invalid
  Return
invalid:
  MessageBox MB_OK "请在墨刻 Studio 中点击检查更新。如需首次安装，请下载便携版 ZIP。"
  Abort
FunctionEnd

Section
  SetOutPath "$Work\new"
  File /r "${SOURCE}\*"
  SetOutPath "$Work"
  FileOpen $0 "$Work\ready" w
  FileClose $0
  StrCpy $1 300
wait:
  IfFileExists "$Work\cancel" cancelled
  IfFileExists "$Work\install" install
  Sleep 100
  IntOp $1 $1 - 1
  IntCmp $1 0 cancelled cancelled wait
install:
  Sleep 800
  StrCpy $1 80
retry:
  ClearErrors
  Rename "$Target" "$Work\previous"
  IfErrors 0 apply
  Sleep 250
  IntOp $1 $1 - 1
  IntCmp $1 0 failed failed retry
apply:
  ClearErrors
  Rename "$Work\new" "$Target"
  IfErrors 0 success
  Rename "$Work\previous" "$Target"
failed:
  FileOpen $0 "$EXEPATH.error" w
  FileClose $0
  MessageBox MB_OK "无法替换程序，请检查目录权限和文件占用。备份目录为 $Work"
  Quit
success:
  Delete "$Work\install"
  Delete "$Work\ready"
  StrCmp $Restart "1" 0 cancelled
  SetOutPath "$Target"
  Exec '"$Target\墨刻Studio.exe"'
cancelled:
SectionEnd
