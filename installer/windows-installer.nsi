Unicode True
RequestExecutionLevel user
!include LogicLib.nsh

!ifndef VERSION
  !error "VERSION is required"
!endif
!ifndef INPUT_EXE
  !error "INPUT_EXE is required"
!endif
!ifndef APP_ICON
  !error "APP_ICON is required"
!endif
!ifndef NODE_LICENSE
  !error "NODE_LICENSE is required"
!endif
!ifndef OUTPUT_EXE
  !error "OUTPUT_EXE is required"
!endif

Name "Antigravity Hub"
OutFile "${OUTPUT_EXE}"
Icon "${APP_ICON}"
UninstallIcon "${APP_ICON}"
InstallDir "$LOCALAPPDATA\Programs\Antigravity Hub"
InstallDirRegKey HKCU "Software\Antigravity Hub" "InstallDir"
SetCompressor /SOLID lzma

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "Install"
  SetShellVarContext current
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "/oname=Antigravity Hub update.exe" "${INPUT_EXE}"
  ExecWait '"$PLUGINSDIR\Antigravity Hub update.exe" --prepare-update' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "无法安全关闭正在运行的 Antigravity Hub，安装已取消。" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  SetOutPath "$INSTDIR"
  ClearErrors
  File "/oname=Antigravity Hub.exe" "${INPUT_EXE}"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP "主程序被占用或写入失败，安装已取消；当前正式版本未变更。" /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}
  File "/oname=AppIcon.ico" "${APP_ICON}"
  File "/oname=NODE_LICENSE.txt" "${NODE_LICENSE}"

  WriteRegStr HKCU "Software\Antigravity Hub" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub" "DisplayName" "Antigravity Hub"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub" "NoRepair" 1

  CreateDirectory "$SMPROGRAMS\Antigravity Hub"
  CreateShortCut "$SMPROGRAMS\Antigravity Hub\Antigravity Hub.lnk" "$INSTDIR\Antigravity Hub.exe" "" "$INSTDIR\AppIcon.ico"
  CreateShortCut "$DESKTOP\Antigravity Hub.lnk" "$INSTDIR\Antigravity Hub.exe" "" "$INSTDIR\AppIcon.ico"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 清理旧版本（Antigravity Quota Injector）残留安装目录、快捷方式与卸载注册表项
  ReadRegStr $R0 HKCU "Software\Antigravity Quota Injector" "InstallDir"
  ${If} $R0 == ""
    StrCpy $R0 "$LOCALAPPDATA\Programs\Antigravity Quota Injector"
  ${EndIf}
  ${If} $R0 != $INSTDIR
  ${AndIf} ${FileExists} "$R0\Antigravity Quota Injector.exe"
    Delete "$R0\Antigravity Quota Injector.exe"
    Delete "$R0\AppIcon.ico"
    Delete "$R0\NODE_LICENSE.txt"
    Delete "$R0\Uninstall.exe"
    RMDir "$R0"
  ${EndIf}
  Delete "$DESKTOP\Antigravity Quota Injector.lnk"
  Delete "$DESKTOP\Antigravity Quota.lnk"
  Delete "$SMPROGRAMS\Antigravity Quota Injector\Antigravity Quota Injector.lnk"
  Delete "$SMPROGRAMS\Antigravity Quota.lnk"
  RMDir "$SMPROGRAMS\Antigravity Quota Injector"
  DeleteRegKey HKCU "Software\Antigravity Quota Injector"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Quota Injector"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ${If} ${FileExists} "$INSTDIR\Antigravity Hub.exe"
    ExecWait '"$INSTDIR\Antigravity Hub.exe" --prepare-update' $0
  ${EndIf}
  Delete "$DESKTOP\Antigravity Hub.lnk"
  Delete "$SMPROGRAMS\Antigravity Hub\Antigravity Hub.lnk"
  RMDir "$SMPROGRAMS\Antigravity Hub"
  Delete "$INSTDIR\Antigravity Hub.exe"
  Delete "$INSTDIR\AppIcon.ico"
  Delete "$INSTDIR\NODE_LICENSE.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Antigravity Hub"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Antigravity Hub"
SectionEnd
