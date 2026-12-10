; KINVPS Windows installer (Inno Setup).
; Per-user install: no admin rights needed, data stays in %LOCALAPPDATA%\KINVPS
; (the app's ./data folder next to the exe is NOT used by the installed copy
; unless you run it from there — see README "Desktop app").
; Build:  ISCC.exe installer\kinvps.iss   (needs target\release\kinvps.exe)

#define MyAppName "KINVPS"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "KINVPS"
#define MyAppExeName "kinvps.exe"

[Setup]
AppId={{8F3E2A4B-9C1D-4E5F-A6B7-2D3C4E5F6071}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={localappdata}\Programs\KINVPS
DefaultGroupName=KINVPS
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=kinvps-setup
SetupIconFile=..\assets\kinvps.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName=KINVPS
UninstallDisplayIcon={app}\{#MyAppExeName}
VersionInfoVersion=1.0.0.0
VersionInfoCompany=KINVPS
VersionInfoDescription=KINVPS - VPS Manager (desktop app)
VersionInfoProductName=KINVPS

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: checkedonce

[Files]
Source: "..\target\release\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\KINVPS"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--desktop"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "KINVPS desktop app"
Name: "{userdesktop}\KINVPS"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--desktop"; IconFilename: "{app}\{#MyAppExeName}"; Comment: "KINVPS desktop app"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Parameters: "--desktop"; Description: "Launch KINVPS"; Flags: nowait postinstall skipifsilent
