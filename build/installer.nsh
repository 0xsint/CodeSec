; The optional parts of CodeSec. The choice is written to resources\features.json, which
; features.js reads, and kept in the registry so that an update starts from it.
!include LogicLib.nsh
!include nsDialogs.nsh
!include WinVer.nsh

!ifndef BUILD_UNINSTALLER
  Var OptSsh
  Var OptServer
  Var OptNetwork
  Var OptGitExclude
  Var OptContainers
  Var OptExplorerMenu
  Var BoxSsh
  Var BoxServer
  Var BoxNetwork
  Var BoxGitExclude
  Var BoxContainers
  Var BoxExplorerMenu
!endif

!macro readOption VAR NAME
  ClearErrors
  ReadRegDWORD ${VAR} SHELL_CONTEXT "Software\CodeSec\Features" "${NAME}"
  ${If} ${Errors}
    StrCpy ${VAR} 1
  ${EndIf}
!macroend

!macro writeOption VAR NAME END
  WriteRegDWORD SHELL_CONTEXT "Software\CodeSec\Features" "${NAME}" ${VAR}
  ${If} ${VAR} == 1
    FileWrite $9 '"${NAME}":true${END}'
  ${Else}
    FileWrite $9 '"${NAME}":false${END}'
  ${EndIf}
!macroend

; Before the old version is removed, and also when installing silently.
!macro customInit
  !insertmacro readOption $OptSsh "ssh"
  !insertmacro readOption $OptServer "server"
  !insertmacro readOption $OptNetwork "network"
  !insertmacro readOption $OptGitExclude "gitExclude"
  !insertmacro readOption $OptContainers "containers"
  !insertmacro readOption $OptExplorerMenu "explorerMenu"
!macroend

!macro customPageAfterChangeDir
  Page custom featuresShow featuresLeave

  Function featuresShow
    ${If} ${isUpdated}
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Optional parts" "Choose what CodeSec should include."
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    ${NSD_CreateCheckbox} 0 0 100% 12u "SSH: browse servers, transfer files, edit files on them"
    Pop $BoxSsh
    ${NSD_SetState} $BoxSsh $OptSsh
    ${NSD_OnClick} $BoxSsh featuresSsh
    ${NSD_CreateCheckbox} 12u 18u 95% 12u "CodeSec on the server: open folders there with every feature (needs SSH)"
    Pop $BoxServer
    ${NSD_SetState} $BoxServer $OptServer
    ${NSD_CreateCheckbox} 0 36u 100% 12u "Windows shares (SMB) and Remote Desktop (RDP): browse and transfer files"
    Pop $BoxNetwork
    ${NSD_SetState} $BoxNetwork $OptNetwork
    ${NSD_CreateCheckbox} 0 54u 100% 12u "Exclude files from GitHub, or include them again"
    Pop $BoxGitExclude
    ${NSD_SetState} $BoxGitExclude $OptGitExclude
    ${NSD_CreateCheckbox} 0 72u 100% 12u "Containers: open folders in Docker, Podman, dev containers and WSL"
    Pop $BoxContainers
    ${NSD_SetState} $BoxContainers $OptContainers
    ${If} ${AtLeastBuild} 22000
      ${NSD_CreateCheckbox} 0 90u 100% 20u "Show \"Open with CodeSec\" in the first right-click menu of Windows 11 (makes this computer trust CodeSec's menu certificate, which needs an administrator)"
      Pop $BoxExplorerMenu
      ${NSD_AddStyle} $BoxExplorerMenu ${BS_MULTILINE}
      ${NSD_SetState} $BoxExplorerMenu $OptExplorerMenu
    ${EndIf}
    ${NSD_CreateLabel} 0 118u 100% 12u "To change this later, run this installer again."
    Pop $0
    ${If} $OptSsh != 1
      EnableWindow $BoxServer 0
    ${EndIf}
    nsDialogs::Show
  FunctionEnd

  Function featuresSsh
    Pop $0
    ${NSD_GetState} $BoxSsh $0
    EnableWindow $BoxServer $0
  FunctionEnd

  Function featuresLeave
    ${NSD_GetState} $BoxSsh $OptSsh
    ${NSD_GetState} $BoxServer $OptServer
    ${NSD_GetState} $BoxNetwork $OptNetwork
    ${NSD_GetState} $BoxGitExclude $OptGitExclude
    ${NSD_GetState} $BoxContainers $OptContainers
    ${If} ${AtLeastBuild} 22000
      ${NSD_GetState} $BoxExplorerMenu $OptExplorerMenu
    ${EndIf}
  FunctionEnd
!macroend

; "Open with CodeSec" in Explorer, for the current user only.
!macro addMenu KEY ARG
  WriteRegStr HKCU "Software\Classes\${KEY}\shell\CodeSec" "" "Open with CodeSec"
  WriteRegStr HKCU "Software\Classes\${KEY}\shell\CodeSec" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "Software\Classes\${KEY}\shell\CodeSec\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "${ARG}"'
!macroend

; Windows only registers a package whose certificate the computer trusts. "Trusted people" covers this
; one certificate for apps, not websites or other publishers, and its key no longer exists (scripts/explorer.js).
; CodeSec then registers the menu itself when it starts (explorer-menu.js).
!define MENU_CERT "CodeSec Explorer Menu"
!macro trustMenu
  ${If} $OptExplorerMenu == 1
  ${AndIf} ${AtLeastBuild} 22000
  ${AndIf} ${FileExists} "$INSTDIR\resources\explorer\menu.cer"
    StrCpy $8 '/d /c ""$SYSDIR\certutil.exe" -delstore TrustedPeople "${MENU_CERT}" & "$SYSDIR\certutil.exe" -f -addstore TrustedPeople "$INSTDIR\resources\explorer\menu.cer""'
    UserInfo::GetAccountType
    Pop $0
    ${If} $0 == "Admin"
      nsExec::Exec '"$SYSDIR\cmd.exe" $8'
      Pop $0
    ${Else}
      ExecShellWait "runas" "$SYSDIR\cmd.exe" '$8' SW_HIDE
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstall
  FileOpen $9 "$INSTDIR\resources\features.json" w
  FileWrite $9 "{"
  !insertmacro writeOption $OptSsh "ssh" ","
  !insertmacro writeOption $OptServer "server" ","
  !insertmacro writeOption $OptNetwork "network" ","
  !insertmacro writeOption $OptGitExclude "gitExclude" ","
  !insertmacro writeOption $OptContainers "containers" ","
  !insertmacro writeOption $OptExplorerMenu "explorerMenu" "}"
  FileClose $9
  !insertmacro trustMenu
  !insertmacro addMenu "*" "%1"
  !insertmacro addMenu "Directory" "%1"
  !insertmacro addMenu "Directory\Background" "%V"
  ; Links that open CodeSec (app-link.js)
  WriteRegStr HKCU "Software\Classes\codesec" "" "URL:CodeSec"
  WriteRegStr HKCU "Software\Classes\codesec" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\codesec\DefaultIcon" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "Software\Classes\codesec\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  ; Not for an update: the new version replaces both, and Explorer would lose the entry in between.
  ${IfNot} ${isUpdated}
    nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-AppxPackage CodeSec.ExplorerMenu | Remove-AppxPackage"'
    Pop $0
    nsExec::Exec '"$SYSDIR\certutil.exe" -delstore TrustedPeople "CodeSec Explorer Menu"'
    Pop $0
    RMDir /r "$LOCALAPPDATA\CodeSec\explorer-menu"
  ${EndIf}
  DeleteRegKey SHELL_CONTEXT "Software\CodeSec\Features"
  DeleteRegKey /ifempty SHELL_CONTEXT "Software\CodeSec"
  DeleteRegKey HKCU "Software\Classes\codesec"
  DeleteRegKey HKCU "Software\Classes\*\shell\CodeSec"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\CodeSec"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\CodeSec"
!macroend
