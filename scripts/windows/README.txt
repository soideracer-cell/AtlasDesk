AtlasDesk for Windows x64

Extract the entire ZIP to a local directory and run AtlasDesk.exe.
When Microsoft Edge WebView2 Evergreen is installed, AtlasDesk opens a
separate desktop window with no extra console. Closing the window stops
the board server started by that window. If WebView2 is missing, use the
offered browser fallback or run AtlasDesk.exe --browser from a terminal.
The fallback starts the old console/browser workflow; use Ctrl+C to stop it.

The Node.js runtime, production dependencies and small WebView2 SDK loader
are included. The full WebView2 Runtime is not bundled. For isolated testing,
ATLASDESK_WEBVIEW_RUNTIME may point to an unpacked Microsoft Fixed Version.
When Evergreen is missing, the app also recognizes a manually provisioned
WebView2Runtime folder next to the EXE. The folder must directly contain
msedgewebview2.exe.
Read BUILD-INFO.json for the package version and exact source commit, and the
versioned RELEASE_v*.md for upgrade and rollback steps.

AtlasDesk creates a verified recovery point before opening existing data with
a new version. Open PowerShell in the application directory:

  .\AtlasDesk.Cli.exe --list-backups
  .\AtlasDesk.Cli.exe --backup-now
  .\AtlasDesk.Cli.exe --backup-incremental
  .\AtlasDesk.Cli.exe --data-health
  .\AtlasDesk.Cli.exe --verify-backup BACKUP_ID
  .\AtlasDesk.Cli.exe --restore-backup BACKUP_ID --restore-to "D:\AtlasDesk-Recovered"

Keep the action first, then append --backup-root "D:\AtlasDesk Backups" if
using a separate repository. RECOVERY.txt includes both command templates.

Close the active board before creating a manual recovery point. Restore writes
AtlasDesk-Data inside the new destination. To roll back, place the old portable
application beside the restored AtlasDesk-Data directory. The backup-settings.json
file in the storage root supports intervalHours, keep, maxBytes and incremental.

With portable.flag, AtlasDesk creates an AtlasDesk-Data folder next to the app
folder. Board contains your board and attachments, and Inbox holds files for
Agent import. Keep the app folder in a writable location. Close AtlasDesk and
copy both folders together to carry your data to another Windows x64 computer.
All boards created from the board picker are stored inside AtlasDesk-Data.
AtlasDesk opens a new board without using another board's card capacity.

Without portable.flag, the default locations are %LOCALAPPDATA%\AtlasDesk\Board
and %LOCALAPPDATA%\AtlasDesk\Inbox.

Drop a file onto the canvas in a browser with local file access. Confirm the
browser's permission request when prompted. The original is removed after
AtlasDesk saves the managed file. Open and Folder both use that same file.
For a portable tool, put external-tools.json in AtlasDesk-Data (or
%LOCALAPPDATA%\AtlasDesk for the standard package). Set each extension's
executable path and args as in this example:
{"docx":{"executable":"Tools/Writer/swriter.exe","args":["{file}"]}}

After selecting the intended board, choose Connect Agent to copy instructions or
the stdio MCP configuration for the current board. After moving the app, use
Connect Agent again to get the configuration for its new location.
