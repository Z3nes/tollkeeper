// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace TollkeeperApp
{
    static class Program
    {
        private const string MutexName = "Local\\TollkeeperDashboardApp";
        private const string AppTitle = "Tollkeeper";
        private const string ConfigName = "tollkeeper.json";
        private const string RepoConfigName = "tollkeeper.config.json";
        private const string EnvLang = "TOLLKEEPER_LANG";

        private static Process _serverProcess;
        private static string _repoRoot;
        private static string _exeDir;
        private static string _dashboardUrl;
        private static int _dashboardPort;
        private static string _dashboardToken;
        private static NotifyIcon _trayIcon;
        private static bool _stopping;

        private static string _activeLocale = "en";
        private static Dictionary<string, string> _enCatalog = new Dictionary<string, string>();
        private static Dictionary<string, string> _activeCatalog = new Dictionary<string, string>();

        private static ToolStripMenuItem _openItem;
        private static ToolStripMenuItem _langItem;
        private static ToolStripMenuItem _langEnItem;
        private static ToolStripMenuItem _langTrItem;
        private static ToolStripMenuItem _stopItem;
        private static ToolStripMenuItem _exitItem;

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            _exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string repoError;
            _repoRoot = FindRepoRoot(_exeDir, out repoError);

            InitLocale();

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    if (!string.IsNullOrEmpty(_repoRoot) && TryOpenExistingInstance(_repoRoot))
                    {
                        return;
                    }
                    MessageBox.Show(
                        T("windowsApp.alreadyRunning", "product", AppTitle),
                        AppTitle,
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information
                    );
                    return;
                }

                if (string.IsNullOrEmpty(_repoRoot))
                {
                    MessageBox.Show(repoError, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                if (TryOpenExistingInstance(_repoRoot))
                {
                    LogLine("Existing dashboard instance found; browser opened.");
                    return;
                }

                string runtimeError;
                string nodeExe = CheckRuntime(_repoRoot, out runtimeError);
                if (string.IsNullOrEmpty(nodeExe))
                {
                    LogLine("Runtime preflight failed.");
                    MessageBox.Show(runtimeError, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }

                string startError;
                if (!StartDashboardServer(nodeExe, _repoRoot, out startError))
                {
                    LogLine("Dashboard server failed to start.");
                    MessageBox.Show(startError, AppTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                    CleanupProcess();
                    return;
                }

                LogLine("Dashboard ready (port " + _dashboardPort + ").");
                OpenBrowser(_dashboardUrl);
                RunTrayLoop();
            }
        }

        private static void InitLocale()
        {
            _enCatalog = LoadCatalogFile("en");
            string envLang = NormalizeLocale(Environment.GetEnvironmentVariable(EnvLang));
            string cfgLang = ReadRepoConfigLanguage();
            string osLang = NormalizeLocale(CultureInfo.CurrentUICulture.TwoLetterISOLanguageName);
            _activeLocale = !string.IsNullOrEmpty(envLang) ? envLang
                          : !string.IsNullOrEmpty(cfgLang) ? cfgLang
                          : !string.IsNullOrEmpty(osLang) ? osLang
                          : "en";
            _activeCatalog = _activeLocale == "en" ? _enCatalog : LoadCatalogFile(_activeLocale);
        }

        private static string NormalizeLocale(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return null;
            string s = raw.Trim().ToLowerInvariant().Replace('_', '-');
            if (s == "auto") return null;
            if (s == "en" || s.StartsWith("en-")) return "en";
            if (s == "tr" || s.StartsWith("tr-")) return "tr";
            return null;
        }

        private static string ReadRepoConfigLanguage()
        {
            if (string.IsNullOrEmpty(_repoRoot)) return null;
            try
            {
                string cfg = Path.Combine(_repoRoot, RepoConfigName);
                if (!File.Exists(cfg)) return null;
                string json = File.ReadAllText(cfg, Encoding.UTF8);
                Match m = Regex.Match(json, "\"language\"\\s*:\\s*\"([^\"]+)\"");
                if (m.Success) return NormalizeLocale(m.Groups[1].Value);
            }
            catch { }
            return null;
        }

        private static Dictionary<string, string> LoadCatalogFile(string locale)
        {
            Dictionary<string, string> map = new Dictionary<string, string>();
            string[] candidates = new[] {
                Path.Combine(_exeDir ?? "", "i18n", locale + ".json"),
                !string.IsNullOrEmpty(_repoRoot) ? Path.Combine(_repoRoot, "src", "i18n", locale + ".json") : ""
            };
            foreach (string path in candidates)
            {
                if (string.IsNullOrEmpty(path) || !File.Exists(path)) continue;
                try
                {
                    string json = File.ReadAllText(path, Encoding.UTF8);
                    foreach (Match m in Regex.Matches(json, "\"([^\"]+)\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\""))
                    {
                        string k = m.Groups[1].Value;
                        string v = Regex.Unescape(m.Groups[2].Value);
                        map[k] = v;
                    }
                    if (map.Count > 0) return map;
                }
                catch { }
            }
            return map;
        }

        private static string T(string key, params string[] kv)
        {
            string val;
            if (!_activeCatalog.TryGetValue(key, out val))
            {
                if (!_enCatalog.TryGetValue(key, out val))
                {
                    val = key;
                }
            }
            if (kv != null)
            {
                for (int i = 0; i + 1 < kv.Length; i += 2)
                {
                    val = val.Replace("{" + kv[i] + "}", kv[i + 1] ?? "");
                }
            }
            return val;
        }

        private static void SwitchLanguage(string locale)
        {
            _activeLocale = locale == "tr" ? "tr" : "en";
            _activeCatalog = _activeLocale == "en" ? _enCatalog : LoadCatalogFile(_activeLocale);
            UpdateTrayLabels();
            PostLanguageToDashboard(_activeLocale);
        }

        private static void UpdateTrayLabels()
        {
            if (_openItem != null) _openItem.Text = T("windowsApp.tray.open");
            if (_langItem != null) _langItem.Text = T("windowsApp.tray.language");
            if (_langEnItem != null) _langEnItem.Checked = _activeLocale == "en";
            if (_langTrItem != null) _langTrItem.Checked = _activeLocale == "tr";
            if (_stopItem != null) _stopItem.Text = T("windowsApp.tray.stop");
            if (_exitItem != null) _exitItem.Text = T("windowsApp.tray.exit");
        }

        private static void PostLanguageToDashboard(string locale)
        {
            if (_dashboardPort <= 0 || string.IsNullOrEmpty(_dashboardToken)) return;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _dashboardPort + "/api/settings/language");
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers.Add("X-Dashboard-Token", _dashboardToken);
                req.Headers.Add("Origin", "http://127.0.0.1:" + _dashboardPort);
                req.Timeout = 3000;
                byte[] data = Encoding.UTF8.GetBytes("{\"language\":\"" + locale + "\"}");
                req.ContentLength = data.Length;
                using (Stream s = req.GetRequestStream()) s.Write(data, 0, data.Length);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) { }
            }
            catch { }
        }

        private static bool IsValidRepo(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return false;
            try
            {
                return File.Exists(Path.Combine(dir, "package.json")) &&
                       File.Exists(Path.Combine(dir, "scripts", "dashboard.ts"));
            }
            catch { return false; }
        }

        private static string FindRepoRoot(string exeDir, out string error)
        {
            error = null;
            string cfgPath = Path.Combine(exeDir, ConfigName);
            if (File.Exists(cfgPath))
            {
                try
                {
                    string json = File.ReadAllText(cfgPath, Encoding.UTF8);
                    Match m = Regex.Match(json, "\"repoPath\"\\s*:\\s*\"([^\"]+)\"");
                    if (m.Success)
                    {
                        string raw = Regex.Unescape(m.Groups[1].Value).Trim();
                        string candidate = Path.IsPathRooted(raw) ? raw : Path.GetFullPath(Path.Combine(exeDir, raw));
                        if (IsValidRepo(candidate)) return candidate;
                        error = T("windowsApp.repoInvalid", "configName", ConfigName, "product", AppTitle, "candidate", candidate);
                        return null;
                    }
                }
                catch
                {
                    error = T("windowsApp.configUnreadable", "configName", ConfigName);
                    return null;
                }
            }

            if (IsValidRepo(exeDir)) return exeDir;
            try
            {
                DirectoryInfo parent = Directory.GetParent(exeDir.TrimEnd('\\', '/'));
                if (parent != null && IsValidRepo(parent.FullName)) return parent.FullName;
            }
            catch { }

            error = T("windowsApp.repoNotFound", "product", AppTitle, "configName", ConfigName);
            return null;
        }

        private static string CheckRuntime(string repoRoot, out string error)
        {
            error = null;
            string nodeExe = FindNodeExecutable();
            if (string.IsNullOrEmpty(nodeExe))
            {
                error = T("windowsApp.nodeMissing");
                return null;
            }
            string nm = Path.Combine(repoRoot, "node_modules");
            string ajv = Path.Combine(nm, "ajv", "package.json");
            if (!Directory.Exists(nm) || !File.Exists(ajv))
            {
                error = T("windowsApp.depsMissing");
                return null;
            }
            return nodeExe;
        }

        private static string FindNodeExecutable()
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("where.exe", "node.exe");
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    string outText = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(3000);
                    if (p.ExitCode == 0 && !string.IsNullOrWhiteSpace(outText))
                    {
                        string first = outText.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)[0].Trim();
                        if (File.Exists(first)) return first;
                    }
                }
            }
            catch { }
            string[] fallbacks = new[] {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe")
            };
            foreach (string f in fallbacks)
            {
                if (File.Exists(f)) return f;
            }
            return null;
        }

        private static bool TryOpenExistingInstance(string repoRoot)
        {
            string instFile = Path.Combine(repoRoot, ".state", "dashboard-instance.json");
            if (!File.Exists(instFile)) return false;
            try
            {
                string json = File.ReadAllText(instFile, Encoding.UTF8);
                Match pm = Regex.Match(json, "\"port\"\\s*:\\s*(\\d+)");
                Match um = Regex.Match(json, "\"url\"\\s*:\\s*\"(http://127\\.0\\.0\\.1:[^\"]+)\"");
                if (!pm.Success || !um.Success) return false;
                int port = int.Parse(pm.Groups[1].Value);
                string url = Regex.Unescape(um.Groups[1].Value);
                bool activeRun;
                if (ProbeHealth(port, out activeRun))
                {
                    OpenBrowser(url);
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static bool StartDashboardServer(string nodeExe, string repoRoot, out string error)
        {
            error = null;
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = "--disable-warning=ExperimentalWarning scripts/dashboard.ts --no-open --machine-ready";
            psi.WorkingDirectory = repoRoot;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            ManualResetEventSlim readyEvent = new ManualResetEventSlim(false);
            bool portBusy = false;

            try
            {
                _serverProcess = new Process();
                _serverProcess.StartInfo = psi;
                _serverProcess.EnableRaisingEvents = true;
                _serverProcess.OutputDataReceived += (sender, e) =>
                {
                    if (string.IsNullOrEmpty(e.Data)) return;
                    if (e.Data.StartsWith("DASHBOARD_READY_JSON "))
                    {
                        string payload = e.Data.Substring("DASHBOARD_READY_JSON ".Length);
                        Match pm = Regex.Match(payload, "\"port\"\\s*:\\s*(\\d+)");
                        Match um = Regex.Match(payload, "\"url\"\\s*:\\s*\"(http://127\\.0\\.0\\.1:[^\"]+)\"");
                        if (pm.Success && um.Success)
                        {
                            _dashboardPort = int.Parse(pm.Groups[1].Value);
                            _dashboardUrl = Regex.Unescape(um.Groups[1].Value);
                            Match tm = Regex.Match(_dashboardUrl, "[?&]token=([^&]+)");
                            _dashboardToken = tm.Success ? Uri.UnescapeDataString(tm.Groups[1].Value) : "";
                            readyEvent.Set();
                        }
                    }
                };
                _serverProcess.ErrorDataReceived += (sender, e) =>
                {
                    if (string.IsNullOrEmpty(e.Data)) return;
                    if (e.Data.IndexOf("EADDRINUSE", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        portBusy = true;
                    }
                };
                _serverProcess.Start();
                _serverProcess.BeginOutputReadLine();
                _serverProcess.BeginErrorReadLine();
            }
            catch
            {
                error = T("windowsApp.startFailed");
                return false;
            }

            DateTime deadline = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < deadline)
            {
                if (readyEvent.Wait(150))
                {
                    bool activeRun;
                    if (ProbeHealth(_dashboardPort, out activeRun))
                    {
                        return true;
                    }
                }
                if (_serverProcess.HasExited)
                {
                    error = T("windowsApp.startFailed") + (portBusy ? " (EADDRINUSE)" : " (exit " + _serverProcess.ExitCode + ")");
                    return false;
                }
            }

            error = T("windowsApp.startFailed") + " (" + Path.Combine(repoRoot, ".state", "windows-app.log") + ")";
            return false;
        }

        private static bool ProbeHealth(int port, out bool activeRun)
        {
            activeRun = false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/health");
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return false;
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        string body = sr.ReadToEnd();
                        activeRun = body.IndexOf("\"activeRun\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                        return body.IndexOf("\"ok\":true", StringComparison.OrdinalIgnoreCase) >= 0;
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private static void OpenBrowser(string url)
        {
            if (string.IsNullOrEmpty(url)) return;
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }

        private static void RunTrayLoop()
        {
            ContextMenuStrip menu = new ContextMenuStrip();
            _openItem = new ToolStripMenuItem();
            _openItem.Click += (s, e) => OpenBrowser(_dashboardUrl);

            _langItem = new ToolStripMenuItem();
            _langEnItem = new ToolStripMenuItem("English");
            _langEnItem.Click += (s, e) => SwitchLanguage("en");
            _langTrItem = new ToolStripMenuItem("Türkçe");
            _langTrItem.Click += (s, e) => SwitchLanguage("tr");
            _langItem.DropDownItems.Add(_langEnItem);
            _langItem.DropDownItems.Add(_langTrItem);

            _stopItem = new ToolStripMenuItem();
            _stopItem.Click += (s, e) => RequestStop(false);
            _exitItem = new ToolStripMenuItem();
            _exitItem.Click += (s, e) => RequestStop(true);

            UpdateTrayLabels();

            menu.Items.Add(_openItem);
            menu.Items.Add(_langItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_stopItem);
            menu.Items.Add(_exitItem);

            _trayIcon = new NotifyIcon();
            try
            {
                _trayIcon.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch
            {
                _trayIcon.Icon = SystemIcons.Application;
            }
            _trayIcon.Text = AppTitle + " (127.0.0.1:" + _dashboardPort + ")";
            _trayIcon.ContextMenuStrip = menu;
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += (s, e) => OpenBrowser(_dashboardUrl);

            Application.ApplicationExit += (s, e) =>
            {
                if (_trayIcon != null) _trayIcon.Visible = false;
                CleanupProcess();
            };

            Application.Run();
        }

        private static void RequestStop(bool exitApp)
        {
            if (_stopping) return;
            bool activeRun = false;
            if (_dashboardPort > 0) ProbeHealth(_dashboardPort, out activeRun);

            if (activeRun)
            {
                DialogResult answer = MessageBox.Show(
                    T("windowsApp.confirmStopActive"),
                    AppTitle,
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2
                );
                if (answer != DialogResult.Yes) return;
            }

            _stopping = true;
            LogLine("Dashboard stop requested by user.");
            TryGracefulShutdown();
            CleanupProcess();
            if (_trayIcon != null) _trayIcon.Visible = false;
            if (exitApp || true)
            {
                Application.Exit();
            }
        }

        private static void TryGracefulShutdown()
        {
            if (_dashboardPort <= 0 || string.IsNullOrEmpty(_dashboardToken)) return;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _dashboardPort + "/api/shutdown");
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers.Add("X-Dashboard-Token", _dashboardToken);
                req.Headers.Add("Origin", "http://127.0.0.1:" + _dashboardPort);
                req.Timeout = 3000;
                byte[] data = Encoding.UTF8.GetBytes("{\"confirm\":true}");
                req.ContentLength = data.Length;
                using (Stream s = req.GetRequestStream()) s.Write(data, 0, data.Length);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) { }
                if (_serverProcess != null && !_serverProcess.HasExited)
                {
                    _serverProcess.WaitForExit(3000);
                }
            }
            catch { }
        }

        private static void CleanupProcess()
        {
            try
            {
                if (_serverProcess != null && !_serverProcess.HasExited)
                {
                    _serverProcess.Kill();
                    _serverProcess.WaitForExit(2000);
                }
            }
            catch { }
        }

        private static void LogLine(string message)
        {
            if (string.IsNullOrEmpty(_repoRoot)) return;
            try
            {
                string stateDir = Path.Combine(_repoRoot, ".state");
                Directory.CreateDirectory(stateDir);
                string logFile = Path.Combine(stateDir, "windows-app.log");
                string safe = Regex.Replace(message, "([?&]token=)[^&\\s]+", "$1[REDACTED]", RegexOptions.IgnoreCase);
                File.AppendAllText(logFile, "[" + DateTime.UtcNow.ToString("O") + "] " + safe + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }
    }
}
