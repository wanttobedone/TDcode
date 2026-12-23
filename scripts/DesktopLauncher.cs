// Windows GUI launcher. No shell, user-provided commands or global startup entry.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class DesktopLauncher
{
    private static readonly string Root = Path.GetFullPath(
        Path.Combine(AppDomain.CurrentDomain.BaseDirectory, @"..\.."));
    private static readonly string Desktop = Path.Combine(
        Environment.GetEnvironmentVariable("LOCALAPPDATA"), @"Programs\t3code\T3 Code (Beta).exe");
    private static readonly string Node = Path.Combine(Root, @".tools\node_modules\node-win-x64\bin\node.exe");

    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);

    private static Process ExistingWindow()
    {
        int session;
        using (Process self = Process.GetCurrentProcess()) session = self.SessionId;
        Process match = null;
        foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(Desktop)))
        {
            try
            {
                if (p.SessionId == session && p.MainWindowHandle != IntPtr.Zero &&
                    String.Equals(p.MainModule.FileName, Desktop, StringComparison.OrdinalIgnoreCase) &&
                    (match == null || p.StartTime < match.StartTime))
                {
                    if (match != null) match.Dispose();
                    match = p;
                }
            }
            catch (InvalidOperationException) { } // A helper process just exited.
            catch (System.ComponentModel.Win32Exception) { }
            if (p != match) p.Dispose();
        }
        return match;
    }

    private static Process Open(bool attach, bool first)
    {
        Process existing = ExistingWindow();
        if (existing != null)
        {
            if (!attach)
            {
                IntPtr hwnd = existing.MainWindowHandle;
                if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9); // SW_RESTORE
                SetForegroundWindow(hwnd);
            }
            return existing;
        }
        // A second click can arrive before Electron has created its first window.
        if (attach || !first) return null;
        PrepareHistory();
        var info = new ProcessStartInfo(Desktop) {
            WorkingDirectory = Path.GetDirectoryName(Desktop), UseShellExecute = false
        };
        info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        return Process.Start(info);
    }

    private static ProcessStartInfo HiddenNode(string args)
    {
        var info = new ProcessStartInfo(Node, args) {
            WorkingDirectory = Root, UseShellExecute = false,
            CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden
        };
        info.EnvironmentVariables.Remove("NODE_OPTIONS");
        info.EnvironmentVariables.Remove("NODE_PATH");
        info.EnvironmentVariables["TDCODE_LAUNCHER"] = "1";
        return info;
    }

    private static void PrepareHistory()
    {
        int result = 1;
        try
        {
            var path = Path.Combine(Root, @".local\pending-imports");
            if (!Directory.Exists(path) || (Directory.GetFiles(path, "*.json").Length == 0 &&
                Directory.GetFiles(path, "*.inflight").Length == 0)) return;
            using (var child = Process.Start(HiddenNode("scripts/import-on-start.mjs --pending")))
            {
                // Never interrupt a backup or a database transaction to meet a startup timeout.
                child.WaitForExit();
                result = child.ExitCode;
            }
        }
        catch (Exception) { }
        if (result == 0) return;
        var message = result == 3 ? "T3 的独占锁仍被占用，本次未写入。已保留确认，等服务退出后再从快捷方式打开即可。"
            : result == 4 ? "历史已写入，复核未完成。已保留本机备份，请先核对原对话，不要重复导入。"
            : result == 5 ? "会话状态或内容已变化，暂未写入。请在原对话右键核对并重新确认。"
            : result == 6 ? "T3 版本已变化，已跳过历史导入。请先更新同步工具。"
            : result == 7 ? "部分对话已保存，其他对话暂未写入。请右键各条原对话核对同步状态。"
            : result == 8 ? "有一笔写入状态无法确定，已阻止自动重试。请保留本机备份并核对原对话。"
            : result == 9 ? "无法确认上次 T3 服务已退出，本次未写入。已保留确认，T3 将继续打开。请勿手动删锁或按旧进程号结束任务。"
            : "历史导入未完成。请检查存储空间、备份和同步工具，T3 将继续打开。";
        MessageBox.Show(message, "T3 Code · 同步会话", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    private static void Serve(Process desktop)
    {
        var info = HiddenNode("start.mjs --desktop");
        info.RedirectStandardInput = true;
        for (int attempt = 0; attempt < 3 && !desktop.HasExited; attempt++)
        {
            using (Process child = Process.Start(info))
            {
                // Closing this private pipe also signals EOF if the launcher itself is terminated.
                while (!desktop.WaitForExit(500) && !child.HasExited) { }
                if (desktop.HasExited)
                {
                    child.StandardInput.Close();
                    if (!child.WaitForExit(5000)) child.Kill();
                    return;
                }
                if (child.ExitCode == 0) return;
            }
            if (desktop.WaitForExit(700)) return;
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool attach = args.Length == 1 && args[0] == "--attach";
        if (args.Length > 0 && !attach) return 2;
        using (SHA256 hash = SHA256.Create())
        {
            var id = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Root.ToUpperInvariant())));
            bool first;
            using (var owner = new Mutex(false, @"Local\TDcode-" + id, out first))
            {
                Process desktop;
                try { desktop = Open(attach, first); }
                catch (Exception)
                {
                    if (!attach) MessageBox.Show("找不到或无法打开 T3 Code。请核对安装位置或恢复原快捷方式。", "T3 Code");
                    return 3;
                }
                using (desktop)
                {
                    if (!first) return 0;
                    if (desktop == null) return 4;
                    try { Serve(desktop); }
                    catch (Exception) { return 5; } // A missing helper must never close T3.
                }
                GC.KeepAlive(owner);
            }
        }
        return 0;
    }
}
