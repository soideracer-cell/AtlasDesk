using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class DesktopWindow : Form
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessage(string name);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    private static readonly IntPtr Broadcast = new IntPtr(0xffff);
    private readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill };
    private readonly string app;
    private readonly string data;
    private readonly string import;
    private readonly string root;
    private readonly string profile;
    private readonly uint activateMessage;
    private Uri origin;
    private Process owned;
    private bool closing;
    private bool allowClose;
    private bool navigationStarted;
    private string failure;
    private volatile string startupCode;

    internal static string Run()
    {
        string app = AppDomain.CurrentDomain.BaseDirectory;
        string root = Launcher.GetStorageRoot(app);
        string data = Path.GetFullPath(Environment.GetEnvironmentVariable("ATLASDESK_DATA_DIR") ??
            Path.Combine(root, "Board"));
        string import = Path.GetFullPath(Environment.GetEnvironmentVariable("ATLASDESK_IMPORT_DIR") ??
            Path.Combine(root, "Inbox"));
        string key;
        using (var sha = SHA256.Create())
            key = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(
                data.TrimEnd(Path.DirectorySeparatorChar).ToUpperInvariant()))).Replace("-", "");
        uint activate = RegisterWindowMessage("AtlasDesk.Desktop.Activate." + key);
        bool first;
        using (var instance = new Mutex(true, "Local\\AtlasDesk.Desktop." + key, out first))
        {
            if (!first)
            {
                // A duplicate has no right to stop the first process. Repeat
                // briefly in case the first launcher has not created its HWND.
                for (int i = 0; i < 4; i++)
                {
                    if (activate != 0) PostMessage(Broadcast, activate, IntPtr.Zero, IntPtr.Zero);
                    Thread.Sleep(180);
                }
                return null;
            }
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                string profileRoot = Environment.GetEnvironmentVariable("ATLASDESK_WEBVIEW_DATA_DIR") ??
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "AtlasDesk", "WebView2");
                using (var form = new DesktopWindow(app, root, data, import,
                    Path.Combine(Path.GetFullPath(profileRoot), key), activate))
                {
                    Application.Run(form);
                    form.ReleaseOwnedServer();
                    return form.failure;
                }
            }
            finally { instance.ReleaseMutex(); }
        }
    }

    private DesktopWindow(string app, string root, string data, string import, string profile, uint activate)
    {
        this.app = app;
        this.root = root;
        this.data = data;
        this.import = import;
        this.profile = profile;
        activateMessage = activate;
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        Text = "AtlasDesk";
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1200, 800);
        MinimumSize = new Size(540, 380);
        var icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        if (icon != null) Icon = icon;
        ShowInTaskbar = true;
        Controls.Add(view);
        Shown += LoadBoard;
        FormClosing += CheckClose;
    }

    protected override void WndProc(ref Message message)
    {
        if (activateMessage != 0 && message.Msg == activateMessage)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            SetForegroundWindow(Handle);
        }
        base.WndProc(ref message);
    }

    private async void LoadBoard(object sender, EventArgs args)
    {
        string stage = "WebView2 环境";
        try
        {
            // Default to Evergreen. An explicit developer-supplied Fixed Version
            // can be used for isolated tests. It is not shipped with the app.
            string fixedRuntime = Environment.GetEnvironmentVariable("ATLASDESK_WEBVIEW_RUNTIME");
            if (!String.IsNullOrWhiteSpace(fixedRuntime))
            {
                fixedRuntime = Path.GetFullPath(fixedRuntime);
                if (!File.Exists(Path.Combine(fixedRuntime, "msedgewebview2.exe")))
                {
                    FailStartup("指定的 WebView2 Fixed Runtime 目录中没有 msedgewebview2.exe。请检查解压目录或取消覆盖。");
                    return;
                }
            }
            CoreWebView2Environment environment = null;
            string sidecar = null;
            try
            {
                environment = await CoreWebView2Environment.CreateAsync(fixedRuntime, profile);
            }
            catch (WebView2RuntimeNotFoundException)
            {
                // Optional local sidecar for machines where Evergreen is unavailable.
                // Never create it or bundle it as part of the portable build.
                sidecar = Path.Combine(app, "WebView2Runtime");
                if (!String.IsNullOrEmpty(fixedRuntime) ||
                    !File.Exists(Path.Combine(sidecar, "msedgewebview2.exe"))) throw;
            }
            if (environment == null)
                environment = await CoreWebView2Environment.CreateAsync(sidecar, profile);
            if (closing || IsDisposed) return;
            stage = "WebView2 控件";
            await view.EnsureCoreWebView2Async(environment);
            if (closing || IsDisposed) return;
            stage = "本地服务";
            Directory.CreateDirectory(data);
            Directory.CreateDirectory(import);

            Uri ticket = await Task.Run(() => Launcher.IssueDesktopTicket(data));
            if (closing || IsDisposed) return;
            if (ticket == null)
            {
                owned = StartOwnedServer();
                for (int i = 0; i < 140 && ticket == null; i++)
                {
                    await Task.Delay(120);
                    if (closing || IsDisposed) return;
                    ticket = await Task.Run(() => Launcher.IssueDesktopTicket(data));
                    if (owned.HasExited && ticket == null) break;
                }
            }
            if (closing || IsDisposed) return;
            if (ticket == null)
            {
                failure = startupCode == "port" ? "本机服务端口已被占用。" :
                    startupCode == "lock" ? "画布数据已被其他实例锁定。" :
                    startupCode == "backup" ? "无法完成升级前备份，未打开画布。" :
                    "本机服务未能启动或签发桌面登录票据。";
                allowClose = true;
                Close();
                return;
            }
            origin = new Uri(ticket.GetLeftPart(UriPartial.Authority) + "/");
            stage = "桌面页面";
            ConfigureWebView(environment);
            navigationStarted = true;
            view.CoreWebView2.Navigate(ticket.AbsoluteUri);
        }
        catch (WebView2RuntimeNotFoundException error)
        {
            FailStartup("没有找到可用的 Microsoft Edge WebView2 Runtime。即使 Windows 显示已安装，运行时文件也可能缺失。请通过微软官方安装程序安装或修复 x64 Evergreen Runtime。", stage, error);
        }
        catch (Exception error)
        {
            string hint = stage.StartsWith("WebView2", StringComparison.Ordinal)
                ? "无法初始化桌面窗口。请确认运行时正常，当前用户可写入 WebView2 配置目录，且便携包完整解压。"
                : "桌面启动未完成。请确认便携包完整解压、本地数据目录可写，再重试。";
            FailStartup(hint, stage, error);
        }
    }

    private void FailStartup(string hint, string stage = null, Exception error = null)
    {
        if (closing || IsDisposed) return;
        failure = error == null ? hint : DesktopEntry.Diagnostic(hint, stage, error);
        allowClose = true;
        Close();
    }

    private Process StartOwnedServer()
    {
        var args = new List<string> {
            Path.Combine(app, "server", "dist", "main.js"), "--desktop", "--desktop-host",
            "--data-dir", data, "--import-root", import, "--tools-root", root
        };
        if (!Directory.EnumerateFileSystemEntries(data).Any()) args.Add("--init");
        string port = Environment.GetEnvironmentVariable("ATLASDESK_PORT");
        if (!String.IsNullOrEmpty(port)) args.AddRange(new[] { "--port", port });
        var server = Process.Start(new ProcessStartInfo {
            FileName = Path.Combine(app, "runtime", "node.exe"),
            Arguments = String.Join(" ", args.Select(Launcher.Quote)),
            WorkingDirectory = app,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        });
        // Asynchronously drain both pipes. No credential or raw path enters a log.
        server.OutputDataReceived += (s, e) => {};
        server.ErrorDataReceived += (s, e) => {
            if (e.Data == null) return;
            if (e.Data.Contains("EADDRINUSE")) startupCode = "port";
            else if (e.Data.StartsWith("Data directory is locked", StringComparison.Ordinal)) startupCode = "lock";
            else if (e.Data.StartsWith("AtlasDesk upgrade backup failed:", StringComparison.Ordinal)) startupCode = "backup";
        };
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();
        return server;
    }

    private bool SameOrigin(string value)
    {
        Uri target;
        return origin != null && Uri.TryCreate(value, UriKind.Absolute, out target) &&
            target.Scheme == origin.Scheme && target.Host == origin.Host &&
            target.Port == origin.Port && target.UserInfo.Length == 0;
    }

    private bool BoardPage(string value)
    {
        return SameOrigin(value) && new Uri(value).AbsolutePath == "/";
    }

    private void ConfigureWebView(CoreWebView2Environment environment)
    {
        var core = view.CoreWebView2;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (s, e) => {
            Uri target;
            if (Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out target) &&
                (target.Scheme == "http" || target.Scheme == "https") && !SameOrigin(e.Request.Uri))
                e.Response = environment.CreateWebResourceResponse(new MemoryStream(), 403, "Blocked", "");
        };
        core.NavigationStarting += (s, e) => {
            if (BoardPage(e.Uri)) return;
            e.Cancel = true;
            if (e.IsUserInitiated && !e.IsRedirected && BoardPage(core.Source)) OpenExternal(e.Uri);
        };
        core.FrameNavigationStarting += (s, e) => { if (!SameOrigin(e.Uri)) e.Cancel = true; };
        core.NewWindowRequested += (s, e) => {
            e.Handled = true;
            if (e.IsUserInitiated && BoardPage(core.Source)) OpenExternal(e.Uri);
        };
        core.PermissionRequested += (s, e) => {
            e.SavesInProfile = false;
            // Let WebView2 display its own per-file consent after the existing
            // canvas confirmation. Never auto-grant even a same-origin request.
            if (e.PermissionKind != CoreWebView2PermissionKind.FileReadWrite ||
                !SameOrigin(e.Uri) || !BoardPage(core.Source))
                e.State = CoreWebView2PermissionState.Deny;
        };
        core.DownloadStarting += (s, e) => {
            string uri = e.DownloadOperation.Uri;
            if (uri.StartsWith("blob:", StringComparison.OrdinalIgnoreCase)) uri = uri.Substring(5);
            if (!BoardPage(core.Source) || !SameOrigin(uri)) e.Cancel = true;
        };
        bool firstNavigation = true;
        core.NavigationCompleted += (s, e) => {
            if (!firstNavigation) return;
            firstNavigation = false;
            if (!e.IsSuccess && !closing)
            {
                failure = "桌面窗口未能加载本机白板。";
                allowClose = true;
                Close();
            }
        };
    }

    private static void OpenExternal(string value)
    {
        Uri uri;
        if (!Uri.TryCreate(value, UriKind.Absolute, out uri) ||
            (uri.Scheme != "http" && uri.Scheme != "https") || uri.UserInfo.Length != 0) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception) { MessageBox.Show("无法打开系统默认浏览器。", "AtlasDesk"); }
    }

    private async Task<string> CloseState()
    {
        var core = view.CoreWebView2;
        if (core == null || !BoardPage(core.Source)) return "unknown";
        try
        {
            var result = core.ExecuteScriptAsync("window.atlasDeskCloseStatus?.() ?? null");
            if (await Task.WhenAny(result, Task.Delay(1800)) != result) return "unknown";
            string value = await result;
            return value == "\"ready\"" || value == "\"editing\"" || value == "\"busy\""
                ? value.Trim('"') : "unknown";
        }
        catch (Exception) { return "unknown"; }
    }

    private async void CheckClose(object sender, FormClosingEventArgs args)
    {
        if (allowClose || !navigationStarted || args.CloseReason == CloseReason.WindowsShutDown)
        {
            closing = true;
            return;
        }
        args.Cancel = true;
        if (closing) return;
        closing = true;
        try
        {
            // Prevent another UI action between the status query and close.
            view.Enabled = false;
            string status = await CloseState();
            if (status == "busy")
            {
                MessageBox.Show(this, "正在保存或处理文件，完成后再关闭。", "AtlasDesk",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (status != "ready")
            {
                string warning = status == "editing" ? "有编辑尚未确认保存。放弃编辑并关闭？" :
                    "无法确认是否有未保存内容。仍要关闭？";
                if (MessageBox.Show(this, warning, "AtlasDesk", MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                    return;
                if (await CloseState() == "busy") return;
            }
            allowClose = true;
            Close();
        }
        finally
        {
            if (!IsDisposed && !allowClose) { view.Enabled = true; closing = false; }
        }
    }

    private void ReleaseOwnedServer()
    {
        if (owned == null) return;
        using (owned)
        {
            try { owned.StandardInput.Close(); }
            catch (IOException) { }
            // A slow disk operation is not forcibly killed. The closed pipe
            // still instructs the exact server we started to shut itself down.
            owned.WaitForExit(30000);
        }
    }
}
