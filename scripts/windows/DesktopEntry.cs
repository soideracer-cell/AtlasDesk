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
        catch (Exception error)
        {
            // Keep backup/proxy/file commands usable even if the WebView DLLs
            // are absent. Do not log exception text containing launch tickets.
            problem = Diagnostic("无法加载桌面组件。请确认下载的是 Windows x64 便携包，并完整解压到可写目录。", "桌面宿主", error);
        }

        return MessageBox(IntPtr.Zero, problem + "\n\n是否用系统默认浏览器打开同一画布？浏览器模式下，关闭 AtlasDesk 控制台才会停止服务。",
            "AtlasDesk", 0x124) == 6 ? Browser() : 1;
    }

    internal static string Diagnostic(string hint, string stage, Exception error)
    {
        // No raw exception text, file paths, tickets or environment variables.
        return hint + "\n诊断：" + stage + " / 0x" + error.GetBaseException().HResult.ToString("X8");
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
