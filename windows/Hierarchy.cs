using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

namespace HierarchyDesktop
{
    static class Program
    {
        private const string DefaultHost = "127.0.0.1";
        private const int DefaultPort = 4317;
        private const int StartupTimeoutMs = 25000;
        private const int PollIntervalMs = 250;

        private static string BaseDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        private static string Host = GetEnv("HIERARCHY_HOST", DefaultHost);
        private static int Port = GetPortEnv();
        private static string BaseUrl = "http://" + FormatHost(Host) + ":" + Port;
        private static string HealthUrl = BaseUrl + "/api/v1/health";

        private static Process ServerProcess;
        private static FileStream LogStream;
        private static StreamWriter LogWriter;
        private static NotifyIcon TrayIcon;
        private static readonly object ServerLock = new object();
        private static bool IsShuttingDown = false;
        private static Mutex SingleInstanceMutex;

        [STAThread]
        static int Main(string[] args)
        {
            if (args.Length > 0)
            {
                string mode = args[0].Trim().ToLowerInvariant();
                if (mode == "--help" || mode == "-h" || mode == "/?")
                {
                    MessageBox.Show(
                        "Hierarchy Desktop Launcher\n\n" +
                        "  (no args)   Launch server, tray icon, and monitor window\n" +
                        "  --server    Run HTTP server headless (no UI/tray)\n" +
                        "  --mcp       Run stdio MCP bridge (hierarchy_mcp.js)\n" +
                        "  --doctor    Run Hierarchy diagnostics\n",
                        "Hierarchy",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                    return 0;
                }
                if (mode == "--mcp") return RunNodePassthrough(@"app\server\mcp\hierarchy_mcp.js", SliceArgs(args, 1));
                if (mode == "--doctor") return RunNodePassthrough(@"app\scripts\doctor.js", SliceArgs(args, 1));
                if (mode == "--server") return RunNodePassthrough(@"app\server\index.js", SliceArgs(args, 1));
            }

            bool createdNew;
            SingleInstanceMutex = new Mutex(true, @"Local\HierarchyMonitorV4_" + Port, out createdNew);
            if (!createdNew)
            {
                OpenAppWindow(BaseUrl);
                return 0;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.ApplicationExit += (s, e) => ShutdownOnce();

            SetupTray();

            if (!IsServerHealthy())
            {
                string err;
                if (!StartServer(out err))
                {
                    ShowError("Could not start Hierarchy", err);
                    ShutdownOnce();
                    return 1;
                }

                if (!WaitForServerHealthy(StartupTimeoutMs))
                {
                    string tail = ReadLogTail("Timed out waiting for " + BaseUrl);
                    StopServer();
                    ShowError("Hierarchy server timed out", tail);
                    ShutdownOnce();
                    return 1;
                }
            }

            OpenAppWindow(BaseUrl);

            try
            {
                TrayIcon.ShowBalloonTip(2500, "Hierarchy is running", "Open at " + BaseUrl + " (use tray icon to quit).", ToolTipIcon.Info);
            }
            catch { }

            Application.Run();
            ShutdownOnce();
            return 0;
        }

        private static string[] SliceArgs(string[] args, int start)
        {
            if (args.Length <= start) return new string[0];
            string[] outArgs = new string[args.Length - start];
            Array.Copy(args, start, outArgs, 0, outArgs.Length);
            return outArgs;
        }

        private static string GetEnv(string name, string fallback)
        {
            string val = Environment.GetEnvironmentVariable(name);
            return string.IsNullOrWhiteSpace(val) ? fallback : val.Trim();
        }

        private static int GetPortEnv()
        {
            string raw = Environment.GetEnvironmentVariable("HIERARCHY_PORT");
            int parsed;
            if (!string.IsNullOrWhiteSpace(raw) && int.TryParse(raw.Trim(), out parsed) && parsed > 0 && parsed <= 65535)
                return parsed;
            return DefaultPort;
        }

        private static string FormatHost(string h)
        {
            if (h.Contains(":") && !h.StartsWith("[")) return "[" + h + "]";
            return h;
        }

        private static string HierarchyHomeDir()
        {
            string custom = Environment.GetEnvironmentVariable("HIERARCHY_HOME");
            if (!string.IsNullOrWhiteSpace(custom)) return custom.Trim();
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".hierarchy");
        }

        private static string LogFilePath()
        {
            return Path.Combine(HierarchyHomeDir(), "app_server.log");
        }

        private static string ResolveAppDir()
        {
            string[] candidates = new string[]
            {
                Path.Combine(BaseDir, "app"),
                BaseDir,
                Environment.CurrentDirectory
            };
            foreach (string c in candidates)
            {
                if (File.Exists(Path.Combine(c, "server", "index.js"))) return c;
            }
            return Path.Combine(BaseDir, "app");
        }

        private static string ResolveNodeBinary()
        {
            string envNode = Environment.GetEnvironmentVariable("HIERARCHY_NODE");
            if (!string.IsNullOrWhiteSpace(envNode) && File.Exists(envNode.Trim()))
                return envNode.Trim();

            string bundled = Path.Combine(BaseDir, "runtime", "node.exe");
            if (File.Exists(bundled)) return bundled;

            string bundledAlt = Path.Combine(BaseDir, "node.exe");
            if (File.Exists(bundledAlt)) return bundledAlt;

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string rawDir in pathEnv.Split(';'))
            {
                string dir = rawDir.Trim();
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }

        private static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            if (arg.IndexOfAny(new char[] { ' ', '\t', '"' }) == -1) return arg;
            return "\"" + arg.Replace("\"", "\\\"") + "\"";
        }

        private static string BuildAugmentedPath(string nodePath)
        {
            string existing = Environment.GetEnvironmentVariable("PATH") ?? "";
            string nodeDir = Path.GetDirectoryName(nodePath) ?? "";
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string opencodeBin = Path.Combine(userProfile, ".opencode", "bin");
            string localBin = Path.Combine(userProfile, ".local", "bin");
            return string.Join(";", new string[] { nodeDir, opencodeBin, localBin, existing });
        }

        private static int RunNodePassthrough(string relativeScript, string[] extraArgs)
        {
            string appDir = ResolveAppDir();
            string scriptPath = Path.Combine(appDir, relativeScript.Replace('/', Path.DirectorySeparatorChar));
            if (relativeScript.StartsWith(@"app\"))
            {
                scriptPath = Path.Combine(BaseDir, relativeScript);
                if (!File.Exists(scriptPath))
                    scriptPath = Path.Combine(appDir, relativeScript.Substring(4));
            }
            string nodePath = ResolveNodeBinary();
            if (nodePath == null || !File.Exists(scriptPath))
            {
                try { Console.Error.WriteLine("Hierarchy: missing node.exe or script: " + scriptPath); } catch { }
                return 1;
            }

            string joinedArgs = QuoteArg(scriptPath);
            foreach (string a in extraArgs) joinedArgs += " " + QuoteArg(a);

            var psi = new ProcessStartInfo
            {
                FileName = nodePath,
                Arguments = joinedArgs,
                WorkingDirectory = appDir,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            };
            psi.EnvironmentVariables["PATH"] = BuildAugmentedPath(nodePath);

            try
            {
                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return 1;
                    var outTask = proc.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
                    var errTask = proc.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
                    var inThread = new Thread(() =>
                    {
                        try { Console.OpenStandardInput().CopyTo(proc.StandardInput.BaseStream); } catch { }
                        try { proc.StandardInput.Close(); } catch { }
                    }) { IsBackground = true };
                    inThread.Start();
                    proc.WaitForExit();
                    try { outTask.Wait(2000); } catch { }
                    try { errTask.Wait(2000); } catch { }
                    return proc.ExitCode;
                }
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("Hierarchy launcher error: " + ex.Message); } catch { }
                return 1;
            }
        }

        private static bool StartServer(out string error)
        {
            error = null;
            lock (ServerLock)
            {
                string appDir = ResolveAppDir();
                string entry = Path.Combine(appDir, "server", "index.js");
                if (!File.Exists(entry))
                {
                    error = "Could not find " + entry + ".\nKeep Hierarchy.exe next to the app\\ folder.";
                    return false;
                }
                string nodePath = ResolveNodeBinary();
                if (nodePath == null)
                {
                    error = "Could not find Node.js runtime (runtime\\node.exe or node.exe on PATH).\nInstall Node.js 22+ from https://nodejs.org/ or re-extract the full Hierarchy package.";
                    return false;
                }

                try
                {
                    Directory.CreateDirectory(HierarchyHomeDir());
                    LogStream = new FileStream(LogFilePath(), FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
                    LogWriter = new StreamWriter(LogStream) { AutoFlush = true };
                }
                catch (Exception ex)
                {
                    error = "Could not create log file: " + ex.Message;
                    return false;
                }

                var psi = new ProcessStartInfo
                {
                    FileName = nodePath,
                    Arguments = QuoteArg(entry),
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["HIERARCHY_HOST"] = Host;
                psi.EnvironmentVariables["HIERARCHY_PORT"] = Port.ToString();
                psi.EnvironmentVariables["PATH"] = BuildAugmentedPath(nodePath);

                try
                {
                    var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                    proc.OutputDataReceived += (s, e) => WriteLog(e.Data);
                    proc.ErrorDataReceived += (s, e) => WriteLog(e.Data);
                    proc.Start();
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    ServerProcess = proc;
                    return true;
                }
                catch (Exception ex)
                {
                    CloseLog();
                    error = "Could not launch Node server: " + ex.Message;
                    return false;
                }
            }
        }

        private static void WriteLog(string line)
        {
            if (line == null) return;
            lock (ServerLock)
            {
                try { if (LogWriter != null) LogWriter.WriteLine(line); } catch { }
            }
        }

        private static void CloseLog()
        {
            try { if (LogWriter != null) LogWriter.Dispose(); } catch { }
            try { if (LogStream != null) LogStream.Dispose(); } catch { }
            LogWriter = null;
            LogStream = null;
        }

        private static string ReadLogTail(string fallback)
        {
            try
            {
                string path = LogFilePath();
                if (!File.Exists(path)) return fallback;
                using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (var sr = new StreamReader(fs))
                {
                    string text = sr.ReadToEnd();
                    if (string.IsNullOrWhiteSpace(text)) return fallback;
                    return text.Length > 1500 ? text.Substring(text.Length - 1500) : text;
                }
            }
            catch
            {
                return fallback;
            }
        }

        private static bool IsServerHealthy()
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(HealthUrl);
                req.Timeout = 800;
                req.ReadWriteTimeout = 800;
                req.Method = "GET";
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    if (resp.StatusCode != HttpStatusCode.OK) return false;
                    using (var sr = new StreamReader(resp.GetResponseStream()))
                    {
                        string body = sr.ReadToEnd();
                        return body.Contains("\"ok\":true") || body.Contains("\"ok\": true");
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private static bool WaitForServerHealthy(int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (IsServerHealthy()) return true;
                lock (ServerLock)
                {
                    if (ServerProcess != null && ServerProcess.HasExited) return false;
                }
                Thread.Sleep(PollIntervalMs);
            }
            return false;
        }

        private static void StopServer()
        {
            Process proc = null;
            lock (ServerLock)
            {
                proc = ServerProcess;
                ServerProcess = null;
            }
            if (proc != null)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        KillProcessTree(proc.Id);
                        proc.WaitForExit(1500);
                    }
                }
                catch { }
                try { proc.Dispose(); } catch { }
            }
            lock (ServerLock)
            {
                CloseLog();
            }
        }

        private static void KillProcessTree(int pid)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "taskkill",
                    Arguments = "/PID " + pid + " /T /F",
                    CreateNoWindow = true,
                    UseShellExecute = false
                };
                using (var p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(3000);
                }
            }
            catch { }
        }

        private static void SetupTray()
        {
            Icon icon;
            try { icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application; }
            catch { icon = SystemIcons.Application; }

            var menu = new ContextMenuStrip();
            menu.Items.Add("Open Hierarchy", null, (s, e) => OpenAppWindow(BaseUrl));
            menu.Items.Add("Open in Default Browser", null, (s, e) => OpenDefaultBrowser(BaseUrl));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Restart Server", null, (s, e) => RestartServer());
            menu.Items.Add("Open Server Log", null, (s, e) => OpenServerLog());
            menu.Items.Add("Open Install Folder", null, (s, e) => OpenFolder(BaseDir));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit Hierarchy", null, (s, e) =>
            {
                ShutdownOnce();
                Application.Exit();
            });

            TrayIcon = new NotifyIcon
            {
                Icon = icon,
                Text = "Hierarchy MCP Monitor (" + BaseUrl + ")",
                ContextMenuStrip = menu,
                Visible = true
            };
            TrayIcon.DoubleClick += (s, e) => OpenAppWindow(BaseUrl);
        }

        private static void RestartServer()
        {
            StopServer();
            string err;
            if (!StartServer(out err))
            {
                ShowError("Could not restart Hierarchy", err);
                return;
            }
            if (!WaitForServerHealthy(StartupTimeoutMs))
            {
                ShowError("Hierarchy server timed out", ReadLogTail("Timed out waiting for " + BaseUrl));
                return;
            }
            try { TrayIcon.ShowBalloonTip(2000, "Hierarchy", "Server restarted on " + BaseUrl, ToolTipIcon.Info); } catch { }
        }

        private static void OpenAppWindow(string url)
        {
            string[] appBrowsers = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };
            foreach (string browser in appBrowsers)
            {
                if (!File.Exists(browser)) continue;
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = "--app=" + QuoteArg(url) + " --window-size=1440,920",
                        UseShellExecute = false
                    };
                    Process.Start(psi);
                    return;
                }
                catch { }
            }
            OpenDefaultBrowser(url);
        }

        private static void OpenDefaultBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                ShowError("Could not open browser", ex.Message + "\n\nOpen manually: " + url);
            }
        }

        private static void OpenServerLog()
        {
            try
            {
                Directory.CreateDirectory(HierarchyHomeDir());
                string log = LogFilePath();
                if (!File.Exists(log)) File.WriteAllText(log, "");
                Process.Start(new ProcessStartInfo { FileName = log, UseShellExecute = true });
            }
            catch { }
        }

        private static void OpenFolder(string folder)
        {
            try { Process.Start(new ProcessStartInfo { FileName = folder, UseShellExecute = true }); } catch { }
        }

        private static void ShowError(string title, string message)
        {
            MessageBox.Show(message, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }

        private static void ShutdownOnce()
        {
            if (IsShuttingDown) return;
            IsShuttingDown = true;
            try
            {
                if (TrayIcon != null)
                {
                    TrayIcon.Visible = false;
                    TrayIcon.Dispose();
                    TrayIcon = null;
                }
            }
            catch { }
            StopServer();
            try
            {
                if (SingleInstanceMutex != null)
                {
                    SingleInstanceMutex.ReleaseMutex();
                    SingleInstanceMutex.Dispose();
                    SingleInstanceMutex = null;
                }
            }
            catch { }
        }
    }
}
