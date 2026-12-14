using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

internal static class Launcher
{
    private const string ListeningPrefix = "AtlasDesk listening at ";
    private const string Locked = "The board is locked. Close the other AtlasDesk instance before reopening it.";

    [STAThread]
    internal static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) return Run();
            if (new[] { "--backup-now", "--backup-before-upgrade", "--backup-incremental", "--data-health", "--list-backups", "--verify-backup", "--restore-backup" }.Contains(args[0]))
                return RunBackupCommand(args);
            if (args.Length != 2) throw new ArgumentException("Expected a mode and its argument.");
            if (args[0] == "--system-proxy") {
                var destination = new Uri(args[1], UriKind.Absolute);
                Uri selected = WebRequest.GetSystemWebProxy().GetProxy(destination);
                if (selected != null && !selected.Equals(destination)) Console.WriteLine(selected.AbsoluteUri);
                return 0;
            }
            if (args[0] == "--reveal-file") {
                Console.WriteLine(RevealFile(args[1]) ? "foreground" : "background");
                return 0;
            }
            if (args[0] == "--reveal-directory") {
                Console.WriteLine(RevealDirectory(args[1]) ? "foreground" : "background");
                return 0;
            }
            if (args[0] == "--open-file") {
                string file = Path.GetFullPath(args[1]);
                if (!File.Exists(file)) throw new FileNotFoundException("AtlasDesk attachment is unavailable.");
                Process.Start(new ProcessStartInfo { FileName = file, UseShellExecute = true });
                return 0;
            }
            throw new ArgumentException("Unrecognized AtlasDesk launcher mode.");
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            if (args.Length == 0 && AutoOpen())
                MessageBox(IntPtr.Zero, "AtlasDesk could not start. Open a terminal and run AtlasDesk.exe to see the error.", "AtlasDesk", 0x10);
            return 1;
        }
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(IntPtr window, string text, string title, uint type);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHParseDisplayName(string path, IntPtr bindingContext, out IntPtr item, uint attributes, out uint result);

    [DllImport("shell32.dll")]
    private static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, IntPtr children, uint flags);

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr window, StringBuilder name, int length);

    private static bool RevealFile(string path)
    {
        string fullPath = Path.GetFullPath(path);
        if (!File.Exists(fullPath)) throw new FileNotFoundException("AtlasDesk attachment is unavailable.");
        IntPtr item;
        uint attributes;
        Marshal.ThrowExceptionForHR(SHParseDisplayName(fullPath, IntPtr.Zero, out item, 0, out attributes));
        try {
            Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0));
        } finally {
            Marshal.FreeCoTaskMem(item);
        }
        return TryForegroundExplorer(Path.GetDirectoryName(fullPath), fullPath);
    }

    private static bool RevealDirectory(string path)
    {
        string folder = Path.GetFullPath(path);
        if (!Directory.Exists(folder)) throw new DirectoryNotFoundException("AtlasDesk attachment folder is unavailable.");
        Process.Start(new ProcessStartInfo { FileName = folder, Verb = "open", UseShellExecute = true });
        return TryForegroundExplorer(folder, null);
    }

    private static IntPtr FindExplorerWindow(dynamic shell, string folder, string file)
    {
        // A selection request being accepted does not mean the Explorer window is in front.
        dynamic windows = shell.Windows();
        for (int i = 0; i < (int)windows.Count; i++)
        {
            try
            {
                dynamic tab = windows.Item(i);
                if (tab == null) continue;
                var window = new IntPtr((long)Convert.ToInt64(tab.HWND));
                var name = new StringBuilder(64);
                GetClassName(window, name, name.Capacity);
                if (name.ToString() != "CabinetWClass" && name.ToString() != "ExploreWClass") continue;

                dynamic view = tab.Document;
                string path = (string)view.Folder.Self.Path;
                if (String.IsNullOrEmpty(path) || !String.Equals(path.TrimEnd('\\'), folder.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                    continue;
                if (file == null) return window;
                dynamic selection = view.SelectedItems();
                for (int index = 0; index < (int)selection.Count; index++)
                    if (String.Equals((string)selection.Item(index).Path, file, StringComparison.OrdinalIgnoreCase))
                        return window;
            }
            catch (COMException) { /* A tab can close while Explorer is being enumerated. */ }
            catch (Microsoft.CSharp.RuntimeBinder.RuntimeBinderException) { /* Not a file-system view. */ }
        }
        return IntPtr.Zero;
    }

    private static bool ForegroundVisible(IntPtr window)
    {
        return window != IntPtr.Zero && IsWindowVisible(window) && !IsIconic(window) &&
            window == GetForegroundWindow();
    }

    private static bool TryForegroundExplorer(string folder, string file)
    {
        try
        {
            var type = Type.GetTypeFromProgID("Shell.Application");
            if (type == null) return false;
            dynamic shell = Activator.CreateInstance(type);
            var time = Stopwatch.StartNew();
            IntPtr window;
            do
            {
                window = FindExplorerWindow(shell, folder, file);
                if (window != IntPtr.Zero) break;
                System.Threading.Thread.Sleep(65);
            } while (time.ElapsedMilliseconds < 1400);
            if (window == IntPtr.Zero) return false;

            // Explorer may hand off to an existing tab. Give the hand-off time to settle,
            // then ask Windows to activate only the Explorer window we can still identify.
            System.Threading.Thread.Sleep(300);
            if (FindExplorerWindow(shell, folder, file) != window) return false;
            if (!ForegroundVisible(window))
            {
                if (IsIconic(window)) ShowWindowAsync(window, 9); // SW_RESTORE
                else if (!IsWindowVisible(window)) ShowWindowAsync(window, 5); // SW_SHOW
                var showTime = Stopwatch.StartNew();
                while ((!IsWindowVisible(window) || IsIconic(window)) && showTime.ElapsedMilliseconds < 450)
                    System.Threading.Thread.Sleep(50);
                if (FindExplorerWindow(shell, folder, file) != window) return false;
                if (!ForegroundVisible(window)) SetForegroundWindow(window);
            }
            System.Threading.Thread.Sleep(250);
            return ForegroundVisible(window) && FindExplorerWindow(shell, folder, file) == window;
        }
        // Observing or activating Explorer must not undo a successful Shell request.
        catch (Exception) { return false; }
    }

    private static int Run()
    {
        string app = AppDomain.CurrentDomain.BaseDirectory;
        string root = GetStorageRoot(app);
        string data = Path.GetFullPath(Environment.GetEnvironmentVariable("ATLASDESK_DATA_DIR") ??
            Path.Combine(root, "Board"));
        string inbox = Path.GetFullPath(Environment.GetEnvironmentVariable("ATLASDESK_IMPORT_DIR") ??
            Path.Combine(root, "Inbox"));
        Directory.CreateDirectory(data);
        Directory.CreateDirectory(inbox);
        bool autoOpen = AutoOpen();
        if (autoOpen && OpenBoard(data)) return 0;

        var arguments = new List<string> {
            Path.Combine(app, "server", "dist", "main.js"), "--desktop", "--data-dir", data,
            "--import-root", inbox, "--tools-root", root
        };
        if (!Directory.EnumerateFileSystemEntries(data).Any())
            arguments.Add("--init");
        string port = Environment.GetEnvironmentVariable("ATLASDESK_PORT");
        if (!String.IsNullOrEmpty(port))
            arguments.AddRange(new[] { "--port", port });

        Console.WriteLine("Board: " + data);
        Console.WriteLine("Import folder: " + inbox);
        Console.CancelKeyPress += (sender, eventArgs) => { eventArgs.Cancel = true; };
        string diagnostic;
        int exit = RunServer(app, data, arguments, autoOpen, out diagnostic);
        if (exit == 0) return 0;
        if (autoOpen && diagnostic == Locked && OpenBoard(data)) return 0;
        if (autoOpen && diagnostic == Locked && HasInactiveLegacyLock(data) &&
            MessageBox(IntPtr.Zero, "An older AtlasDesk left a board lock. Recover it here only if this board is closed on every other computer. Recover and open the board?", "AtlasDesk", 0x124) == 6)
        {
            arguments.Add("--recover-legacy-lock");
            exit = RunServer(app, data, arguments, autoOpen, out diagnostic);
            if (exit == 0) return 0;
        }
        string log = Path.Combine(root, "startup.log");
        string message = diagnostic;
        try
        {
            File.WriteAllText(log, DateTimeOffset.Now.ToString("O") + " " + diagnostic + Environment.NewLine);
            message += Environment.NewLine + log;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        if (autoOpen) MessageBox(IntPtr.Zero, message, "AtlasDesk", 0x10);
        return exit;
    }

    private static bool AutoOpen()
    {
        return Environment.GetEnvironmentVariable("ATLASDESK_NO_BROWSER") != "1";
    }

    private static int RunBackupCommand(string[] args)
    {
        string app = AppDomain.CurrentDomain.BaseDirectory;
        string root = GetStorageRoot(app);
        string data = Environment.GetEnvironmentVariable("ATLASDESK_DATA_DIR") ?? Path.Combine(root, "Board");
        string inbox = Environment.GetEnvironmentVariable("ATLASDESK_IMPORT_DIR") ?? Path.Combine(root, "Inbox");
        var arguments = new List<string> {
            Path.Combine(app, "server", "dist", "main.js"), "--data-dir", Path.GetFullPath(data),
            "--tools-root", root
        };
        if (Directory.Exists(inbox)) arguments.AddRange(new[] { "--import-root", Path.GetFullPath(inbox) });
        arguments.AddRange(args);
        using (Process job = Process.Start(new ProcessStartInfo {
            FileName = Path.Combine(app, "runtime", "node.exe"),
            Arguments = String.Join(" ", arguments.Select(Quote)),
            WorkingDirectory = app,
            UseShellExecute = false
        })) {
            job.WaitForExit();
            return job.ExitCode;
        }
    }

    private static bool HasInactiveLegacyLock(string data)
    {
        try
        {
            string marker = Path.Combine(data, ".atlasdesk.lock", "owner.json");
            if (new FileInfo(marker).Length > 1024) return false;
            string text = File.ReadAllText(marker);
            if (text.Contains("\"host\"")) return false;
            Match match = Regex.Match(text, "\"pid\"\\s*:\\s*(\\d+)");
            int pid;
            if (!match.Success || !Int32.TryParse(match.Groups[1].Value, out pid) || pid <= 0) return false;
            try { using (Process.GetProcessById(pid)) { return false; } }
            catch (ArgumentException) { return true; }
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static int RunServer(string app, string data, List<string> arguments, bool autoOpen, out string diagnostic)
    {
        string failure = "AtlasDesk could not load the board. Check the data directory and the original error in the terminal.";
        var start = new ProcessStartInfo {
            FileName = Path.Combine(app, "runtime", "node.exe"),
            Arguments = String.Join(" ", arguments.Select(Quote)),
            WorkingDirectory = app,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        using (Process server = Process.Start(start))
        {
            server.ErrorDataReceived += (sender, eventArgs) => {
                string error = eventArgs.Data;
                if (error == null) return;
                Console.Error.WriteLine(error);
                if (error.StartsWith("Data directory is locked", StringComparison.Ordinal)) failure = Locked;
                else if (error.StartsWith("AtlasDesk upgrade backup failed:", StringComparison.Ordinal)) failure = error;
                else if (error.IndexOf("EADDRINUSE", StringComparison.Ordinal) >= 0)
                    failure = "The AtlasDesk port is already in use. Close the program using that port and try again.";
            };
            server.BeginErrorReadLine();
            string line;
            while ((line = server.StandardOutput.ReadLine()) != null)
            {
                if (!line.StartsWith("UI token: ", StringComparison.Ordinal) || !autoOpen)
                    Console.WriteLine(line);
                if (line.StartsWith(ListeningPrefix, StringComparison.Ordinal) && autoOpen &&
                    !OpenBoard(data))
                    OpenBrowser(line.Substring(ListeningPrefix.Length));
            }
            server.WaitForExit();
            diagnostic = failure;
            return server.ExitCode;
        }
    }

    internal static string GetStorageRoot(string app)
    {
        if (File.Exists(Path.Combine(app, "portable.flag")))
            return Path.GetFullPath(Path.Combine(app, "..", "AtlasDesk-Data"));

        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (String.IsNullOrEmpty(local))
            throw new InvalidOperationException("Windows did not provide a LocalAppData directory.");
        return Path.Combine(local, "AtlasDesk");
    }

    private static bool OpenBoard(string data)
    {
        Uri ticket = IssueDesktopTicket(data);
        if (ticket == null) return false;
        OpenBrowser(ticket.AbsoluteUri);
        return true;
    }

    internal static Uri IssueDesktopTicket(string data)
    {
        try
        {
            string descriptor = Path.Combine(data, ".atlasdesk.lock", "desktop.txt");
            if (!File.Exists(descriptor) || new FileInfo(descriptor).Length > 256) return null;
            string[] lines = File.ReadAllLines(descriptor);
            Uri origin;
            if (lines.Length != 2 || !Uri.TryCreate(lines[0], UriKind.Absolute, out origin) ||
                origin.Scheme != "http" || origin.Host != "127.0.0.1" || origin.AbsolutePath != "/" ||
                origin.UserInfo != "" || origin.Query != "" || origin.Fragment != "" ||
                !Regex.IsMatch(lines[1], "^[A-Za-z0-9_-]{43}$")) return null;
            var request = (HttpWebRequest)WebRequest.Create(new Uri(origin, "/api/v1/ui-session/issue"));
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.Timeout = 2500;
            request.ReadWriteTimeout = 2500;
            request.Method = "POST";
            request.ContentLength = 0;
            request.Headers[HttpRequestHeader.Authorization] = "Bearer " + lines[1];
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var ticket = new char[44];
                int read = reader.ReadBlock(ticket, 0, ticket.Length);
                string value = new string(ticket, 0, read);
                if (response.StatusCode != HttpStatusCode.OK || !Regex.IsMatch(value, "^[A-Za-z0-9_-]{43}$")) return null;
                return new Uri(origin.AbsoluteUri + "#launch=" + value);
            }
        }
        catch (WebException) { return null; }
        catch (IOException) { return null; }
    }

    internal static string Quote(string argument)
    {
        if (argument.IndexOf('"') >= 0)
            throw new ArgumentException("A Windows launch argument cannot contain a quotation mark.");
        int trailingSlashes = argument.Length - argument.TrimEnd('\\').Length;
        return "\"" + argument + new string('\\', trailingSlashes) + "\"";
    }

    private static void OpenBrowser(string address)
    {
        try
        {
            Process.Start(new ProcessStartInfo(address) { UseShellExecute = true });
        }
        catch (Exception)
        {
            Console.Error.WriteLine("Could not launch the default browser. Restart AtlasDesk to try again.");
        }
    }
}
