using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

internal static class Launcher
{
    private const string ListeningPrefix = "AtlasDesk listening at ";

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) return Run();
            if (args.Length != 2) throw new ArgumentException("Expected a mode and its argument.");
            if (args[0] == "--system-proxy") {
                var destination = new Uri(args[1], UriKind.Absolute);
                Uri selected = WebRequest.GetSystemWebProxy().GetProxy(destination);
                if (selected != null && !selected.Equals(destination)) Console.WriteLine(selected.AbsoluteUri);
                return 0;
            }
            if (args[0] == "--reveal-file") {
                RevealFile(args[1]);
                return 0;
            }
            throw new ArgumentException("Unrecognized AtlasDesk launcher mode.");
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHParseDisplayName(string path, IntPtr bindingContext, out IntPtr item, uint attributes, out uint result);

    [DllImport("shell32.dll")]
    private static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, IntPtr children, uint flags);

    private static void RevealFile(string path)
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
        bool autoOpen = Environment.GetEnvironmentVariable("ATLASDESK_NO_BROWSER") != "1";
        if (autoOpen && OpenBoard(data)) return 0;

        var arguments = new List<string> {
            Path.Combine(app, "server", "dist", "main.js"), "--desktop", "--data-dir", data, "--import-root", inbox
        };
        if (!Directory.EnumerateFileSystemEntries(data).Any())
            arguments.Add("--init");
        string port = Environment.GetEnvironmentVariable("ATLASDESK_PORT");
        if (!String.IsNullOrEmpty(port))
            arguments.AddRange(new[] { "--port", port });

        Console.WriteLine("Board: " + data);
        Console.WriteLine("Import folder: " + inbox);
        Console.CancelKeyPress += (sender, eventArgs) => { eventArgs.Cancel = true; };
        var start = new ProcessStartInfo {
            FileName = Path.Combine(app, "runtime", "node.exe"),
            Arguments = String.Join(" ", arguments.Select(Quote)),
            WorkingDirectory = app,
            UseShellExecute = false,
            RedirectStandardOutput = true
        };
        using (Process server = Process.Start(start))
        {
            string line;
            while ((line = server.StandardOutput.ReadLine()) != null)
            {
                Console.WriteLine(line);
                if (line.StartsWith(ListeningPrefix, StringComparison.Ordinal) && autoOpen &&
                    !OpenBoard(data))
                    OpenBrowser(line.Substring(ListeningPrefix.Length));
            }
            server.WaitForExit();
            return server.ExitCode;
        }
    }

    private static string GetStorageRoot(string app)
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
        try
        {
            string descriptor = Path.Combine(data, ".atlasdesk.lock", "desktop.txt");
            if (!File.Exists(descriptor) || new FileInfo(descriptor).Length > 256) return false;
            string[] lines = File.ReadAllLines(descriptor);
            Uri origin;
            if (lines.Length != 2 || !Uri.TryCreate(lines[0], UriKind.Absolute, out origin) ||
                origin.Scheme != "http" || origin.Host != "127.0.0.1" || origin.AbsolutePath != "/" ||
                origin.UserInfo != "" || origin.Query != "" || origin.Fragment != "" ||
                !Regex.IsMatch(lines[1], "^[A-Za-z0-9_-]{43}$")) return false;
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
                if (response.StatusCode != HttpStatusCode.OK || !Regex.IsMatch(value, "^[A-Za-z0-9_-]{43}$")) return false;
                OpenBrowser(origin.AbsoluteUri + "#launch=" + value);
                return true;
            }
        }
        catch (WebException) { return false; }
        catch (IOException) { return false; }
    }

    private static string Quote(string argument)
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
        catch (Exception error)
        {
            Console.Error.WriteLine("Could not launch the default browser. Restart AtlasDesk to try again.");
            Console.Error.WriteLine(error.Message);
        }
    }
}
