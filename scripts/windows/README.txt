AtlasDesk for Windows x64

Extract the entire ZIP to a local directory and run AtlasDesk.exe.
Keep its console open while using AtlasDesk or its MCP tools.
The launcher opens and signs in to your board in the default browser.
Close the console window or press Ctrl+C to stop AtlasDesk. If startup fails,
the launcher shows a dialog and writes a summary to startup.log where possible.

The Node.js runtime and production dependencies are included.
Read the versioned RELEASE_v*.md file for changes and data upgrade steps.

AtlasDesk creates a verified recovery point before opening existing data with
a new version. Run these commands from a terminal:

  AtlasDesk.exe --list-backups
  AtlasDesk.exe --backup-now
  AtlasDesk.exe --backup-incremental
  AtlasDesk.exe --data-health
  AtlasDesk.exe --verify-backup BACKUP_ID
  AtlasDesk.exe --restore-backup BACKUP_ID --restore-to "D:\AtlasDesk-Recovered"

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
