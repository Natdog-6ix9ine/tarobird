Unicode true
RequestExecutionLevel user
!include "x64.nsh"

!define APP_NAME "TaroBird natdog"
!define APP_EXE "TaroBird-natdog.exe"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\com.tarobot.client.natdog"
Name "${APP_NAME} ${APP_VERSION}"
OutFile "${SETUP_FILE}"
InstallDir "$LOCALAPPDATA\TaroBird-natdog"
SetCompressor /SOLID lzma
Icon "${APP_ICON}"
UninstallIcon "${APP_ICON}"
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "CompanyName" "TaroBird natdog"
VIAddVersionKey "FileDescription" "TaroBird natdog Setup (Windows x64)"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" ""

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "TaroBird natdog requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  SetShellVarContext current
  StrCpy $INSTDIR "$LOCALAPPDATA\TaroBird-natdog"
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0'
  ${If} $0 != -1
    MessageBox MB_ICONSTOP "TaroBird natdog is already installed or its install folder exists. Uninstall natdog before reinstalling. The regular TaroBird installation is not affected." /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Section
  SetOutPath "$INSTDIR"
  File /r "${APP_DIR}\*.*"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
SectionEnd

Function un.onInit
  SetShellVarContext current
  ${If} $INSTDIR != "$LOCALAPPDATA\TaroBird-natdog"
    Abort
  ${EndIf}
FunctionEnd

Section "Uninstall"
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\${APP_EXE}", i 0x40000000, i 7, p 0, i 3, i 0x80, p 0) p.r0'
    ${If} $0 == -1
      MessageBox MB_ICONSTOP "Close TaroBird natdog from its system tray icon, then try again." /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
  InitPluginsDir
  File /oname=$PLUGINSDIR\natdog-stop-host.cjs "${HOST_STOP_SCRIPT}"
  nsExec::Exec /TIMEOUT=100000 '"$INSTDIR\resources\host\node.exe" "$PLUGINSDIR\natdog-stop-host.cjs" "$INSTDIR\resources\host" "$LOCALAPPDATA"'
  Pop $0
  ${If} $0 != "0"
    MessageBox MB_ICONSTOP "The TaroBird natdog background Host could not be confirmed stopped. Close natdog and try uninstalling again." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\${APP_EXE}"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP "Close TaroBird natdog from its system tray icon, then try again." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  !include "${UNINSTALL_FILES}"
  Delete "$SMPROGRAMS\${APP_NAME}.lnk"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd
