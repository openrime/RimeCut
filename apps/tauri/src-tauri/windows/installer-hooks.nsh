; Prepare a new file identity instead of truncating an executable that may still be mapped.
; This runs in the incoming installer, including upgrades launched by older helpers.
Var RimeCutPreviousExecutable
Var RimeCutRestoreFailed
Var RimeCutExecutablePath

!macro NSIS_HOOK_PREINSTALL
  ; Tauri includes this file before defining MAINBINARYNAME. Resolve the filename
  ; here at macro expansion, never inside the eagerly compiled function bodies.
  StrCpy $RimeCutExecutablePath "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Call RimeCutPrepareExecutable
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ${If} $RimeCutPreviousExecutable != ""
    ClearErrors
    Delete "$RimeCutPreviousExecutable"
    ${If} ${Errors}
      DetailPrint "Previous executable remains locked; backup retained at $RimeCutPreviousExecutable"
      ClearErrors
      FileOpen $0 "$INSTDIR\rimecut-install.log" a
      ${IfNot} ${Errors}
        FileWrite $0 "Previous executable remains locked; backup retained at $RimeCutPreviousExecutable$\r$\n"
        FileClose $0
      ${EndIf}
    ${EndIf}
    StrCpy $RimeCutPreviousExecutable ""
  ${EndIf}
  ; A retained backup is diagnostic cleanup, not a failed installation.
  ClearErrors
  Pop $0
!macroend

Function RimeCutRestoreExecutable
  Push $0
  Push $1
  StrCpy $RimeCutRestoreFailed 0
  ${If} $RimeCutPreviousExecutable != ""
    System::Call 'kernel32::MoveFileExW(w "$RimeCutPreviousExecutable", w "$RimeCutExecutablePath", i 1) i.r0 ?e'
    Pop $1
    ${If} $0 != 0
      StrCpy $RimeCutPreviousExecutable ""
    ${Else}
      StrCpy $RimeCutRestoreFailed 1
      DetailPrint "Restore failed (Windows error $1); previous executable retained at $RimeCutPreviousExecutable"
      ClearErrors
      FileOpen $0 "$INSTDIR\rimecut-install.log" a
      ${IfNot} ${Errors}
        FileWrite $0 "Restore failed (Windows error $1); previous executable retained at $RimeCutPreviousExecutable$\r$\n"
        FileClose $0
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

Function .onInstFailed
  Call RimeCutRestoreExecutable
FunctionEnd

; MUI owns .onUserAbort; use its callback instead of defining a duplicate function.
!define MUI_CUSTOMFUNCTION_ABORT RimeCutRestoreExecutable

Function RimeCutPrepareExecutable
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 0
  readiness_retry:
    ; Reserve a same-directory backup. Keep the old file object intact so readers
    ; with shared-delete access cannot prevent NSIS from writing a different object.
    ClearErrors
    GetTempFileName $RimeCutPreviousExecutable "$INSTDIR"
    ${If} ${Errors}
      System::Call 'kernel32::GetLastError() i.r2'
      StrCpy $RimeCutPreviousExecutable ""
      Goto readiness_failed
    ${EndIf}
    System::Call 'kernel32::MoveFileExW(w "$RimeCutExecutablePath", w "$RimeCutPreviousExecutable", i 1) i.r0 ?e'
    Pop $2
    ${If} $0 = 0
      Delete "$RimeCutPreviousExecutable"
      StrCpy $RimeCutPreviousExecutable ""
      ${If} $2 != 2
      ${AndIf} $2 != 3
        Goto readiness_failed
      ${EndIf}
    ${EndIf}
    ; Probe creation at the actual destination, including after uninstall. Match
    ; NSIS's GENERIC_WRITE / FILE_SHARE_READ and never truncate a concurrent file.
    System::Call 'kernel32::CreateFileW(w "$RimeCutExecutablePath", i 0x40000000, i 1, p 0, i 1, i 0x80, p 0) p.r0 ?e'
    Pop $2
    ${If} $0 != -1
      System::Call 'kernel32::CloseHandle(p r0)'
      Goto readiness_done
    ${EndIf}
    Call RimeCutRestoreExecutable
    ${If} $RimeCutRestoreFailed != 0
      Goto readiness_cancel
    ${EndIf}
  readiness_failed:
    ${If} $2 = 5
    ${OrIf} $2 = 32
    ${OrIf} $2 = 33
    ${OrIf} $2 = 80
    ${OrIf} $2 = 183
    ${OrIf} $2 = 1224
      ${If} $1 < 100
        ${If} $1 = 0
          DetailPrint "Waiting to replace $RimeCutExecutablePath..."
        ${EndIf}
        Sleep 100
        IntOp $1 $1 + 1
        Goto readiness_retry
      ${EndIf}
    ${EndIf}
  readiness_cancel:
    StrCpy $3 "$RimeCutExecutablePath is still unavailable for replacement (Windows error $2). Installation cancelled."
    DetailPrint "$3"
    ClearErrors
    FileOpen $0 "$INSTDIR\rimecut-install.log" a
    ${IfNot} ${Errors}
      FileWrite $0 "$3$\r$\n"
      FileClose $0
    ${EndIf}
    IfSilent readiness_quit
    MessageBox MB_OK|MB_ICONSTOP "$3"
  readiness_quit:
    SetErrorLevel 20
    Quit
  readiness_done:
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
