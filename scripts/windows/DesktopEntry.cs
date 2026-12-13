using System;
using System.IO;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

internal static class DesktopEntry
{
    [DllImport("kernel32.dll")] private static extern bool AttachConsole(uint parent);
    [DllImport("kernel32.dll")] private static extern bool AllocConsole();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int MessageBox(IntPtr owner, string text, string title, uint flags);

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--browser") return Browser();
        if (args.Length != 0 || Environment.GetEnvironmentVariable("ATLASDESK_NO_BROWSER") == "1")
        {
            AttachConsole(UInt32.MaxValue);
            return Launcher.Main(args);
        }

        string problem;
        try
        {
            problem = RunWindow();
            if (problem == null) return 0;
        }
        catch (Exception)
        {
            // Keep backup/proxy/file commands usable even if the WebView DLLs
            // are absent. Do not log exception text containing launch tickets.
            problem = "Windows 桌面窗口无法初始化。请检查 Microsoft Edge WebView2 Runtime。";
        }

        return MessageBox(IntPtr.Zero, problem + "\n\n是否用系统浏览器打开画布？",
            "AtlasDesk", 0x124) == 6 ? Browser() : 1;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static string RunWindow()
    {
        return DesktopWindow.Run();
    }

    private static int Browser()
    {
        if (!AttachConsole(UInt32.MaxValue)) AllocConsole();
        return Launcher.Main(new string[0]);
    }
}
