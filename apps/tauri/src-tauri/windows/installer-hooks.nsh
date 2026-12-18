; The new installer owns this check so updates initiated by older helpers also wait.
!macro NSIS_HOOK_PREINSTALL
  !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Call RimeCutWaitForExecutable
!macroend

Function RimeCutWaitForExecutable
  Push $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 0
  readiness_retry:
    ; OPEN_EXISTING with GENERIC_WRITE probes replacement access without truncating bytes.
    ; Share existing readers/writers/deleters; holding this handle during copying would
    ; itself block NSIS, so close it immediately once the file becomes writable.
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\${MAINBINARYNAME}.exe", i 0x40000000, i 7, p 0, i 3, i 0x80, p 0) p.r0 ?e'
    Pop $2
    ${If} $0 != -1
      System::Call 'kernel32::CloseHandle(p r0)'
      Goto readiness_done
    ${EndIf}
    ; No installed executable exists on a fresh installation.
    ${If} $2 = 2
    ${OrIf} $2 = 3
      Goto readiness_done
    ${EndIf}
    ${If} $2 = 5
    ${OrIf} $2 = 32
    ${OrIf} $2 = 33
      ${If} $1 < 100
        ${If} $1 = 0
          DetailPrint "Waiting for ${MAINBINARYNAME}.exe to become writable..."
        ${EndIf}
        Sleep 100
        IntOp $1 $1 + 1
        Goto readiness_retry
      ${EndIf}
    ${EndIf}
    StrCpy $3 "$INSTDIR\${MAINBINARYNAME}.exe is still unavailable for replacement (Windows error $2). Installation cancelled."
    DetailPrint "$3"
    ClearErrors
    FileOpen $0 "$INSTDIR\rimecut-install.log" a
    ${IfNot} ${Errors}
      FileWrite $0 "$3$\r$\n"
      FileClose $0
    ${EndIf}
    IfSilent readiness_cancel
    MessageBox MB_OK|MB_ICONSTOP "$3"
  readiness_cancel:
    SetErrorLevel 20
    Quit
  readiness_done:
    Pop $3
    Pop $2
    Pop $1
    Pop $0
FunctionEnd
