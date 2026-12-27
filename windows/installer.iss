#ifndef AppVersion
  #define AppVersion "4.0.0"
#endif

[Setup]
AppId={{8F6C8D42-9A51-4B68-A76D-9C4D2E8F1A40}
AppName=Hierarchy
AppVersion={#AppVersion}
AppPublisher=Hierarchy
DefaultDirName={localappdata}\Hierarchy
DefaultGroupName=Hierarchy
OutputDir=..\dist
OutputBaseFilename=Hierarchy-Setup-{#AppVersion}
SetupIconFile=..\dist\win-stage\Hierarchy.ico
UninstallDisplayIcon={app}\Hierarchy.exe
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64compatible
DisableProgramGroupPage=yes

[Tasks]
Name: "desktopicon"; Description: "Create a &Desktop shortcut"; GroupDescription: "Additional icons:"; Flags: checked

[Files]
Source: "..\dist\win-stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Hierarchy"; Filename: "{app}\Hierarchy.exe"; IconFilename: "{app}\Hierarchy.ico"
Name: "{autodesktop}\Hierarchy"; Filename: "{app}\Hierarchy.exe"; IconFilename: "{app}\Hierarchy.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\Hierarchy.exe"; Description: "Launch Hierarchy"; Flags: nowait postinstall skipifsilent
