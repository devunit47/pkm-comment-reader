using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Reflection;
using System.Windows.Forms;

[assembly: AssemblyTitle("ぽこめ Reader")]
[assembly: AssemblyProduct("ぽこめ Reader")]

internal static class Launcher
{
    private const string Title = "ぽこめ Reader";
    private static readonly string App = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app");

    // A title match alone could open an unrelated service on the same port.
    private static bool AlreadyRunning(int port)
    {
        var request = WebRequest.CreateHttp("http://127.0.0.1:" + port + "/");
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = 1200;
        request.ReadWriteTimeout = 1200;
        try
        {
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var stream = response.GetResponseStream())
            {
                if (response.StatusCode != HttpStatusCode.OK) throw new InvalidDataException();
                var expected = File.ReadAllBytes(Path.Combine(App, "index.html"));
                var elapsed = Stopwatch.StartNew();
                var buffer = new byte[8192];
                int offset = 0, count;
                while ((count = stream.Read(buffer, 0, buffer.Length)) > 0)
                {
                    if (elapsed.ElapsedMilliseconds > 2000) throw new InvalidDataException();
                    for (int i = 0; i < count; ++i)
                        if (offset >= expected.Length || buffer[i] != expected[offset++]) throw new InvalidDataException();
                }
                if (offset != expected.Length) throw new InvalidDataException();
                return true;
            }
        }
        catch (WebException error)
        {
            if (error.Response != null) error.Response.Dispose();
            if (error.Status == WebExceptionStatus.ConnectFailure || error.Status == WebExceptionStatus.Timeout) return false;
            throw new InvalidDataException();
        }
    }

    private static int Start(int port)
    {
        if (AlreadyRunning(port)) return 0;
        // Launch independently so the background server cannot hold the caller's pipes open.
        Environment.SetEnvironmentVariable("PORT", port.ToString(CultureInfo.InvariantCulture));
        var start = new ProcessStartInfo(Path.Combine(App, "node.exe"), "server.js --portable") {
            WorkingDirectory = App, UseShellExecute = true, WindowStyle = ProcessWindowStyle.Hidden
        };
        using (var child = Process.Start(start))
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.ElapsedMilliseconds < 15000)
            {
                bool ended = child.WaitForExit(150);
                // Another click may have won the race to bind this port.
                if (AlreadyRunning(port)) return ended ? 0 : child.Id;
                if (ended) throw new InvalidDataException();
            }
            if (!child.HasExited) child.Kill();
            throw new TimeoutException();
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        bool silent = args.Length == 1 && args[0] == "--no-browser";
        int port;
        var value = Environment.GetEnvironmentVariable("PORT");
        if (String.IsNullOrEmpty(value)) value = "5174";
        if (!Int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out port) || port < 1 || port > 65535)
            return Error(silent, 2, "PORTは1〜65535の整数で指定してください。");
        foreach (string file in new[] { "node.exe", "server.js", "index.html" })
            if (!File.Exists(Path.Combine(App, file)))
                return Error(silent, 1, "起動に必要なファイルがありません。ZIPをすべて展開してから起動してください。");
        string url = "http://localhost:" + port;
        try
        {
            int pid = Start(port);
            if (silent) Console.WriteLine(pid);
            else Process.Start(new ProcessStartInfo(url + "/") { UseShellExecute = true });
            return 0;
        }
        catch (InvalidDataException)
        {
            return Error(silent, 3, "ポート" + port + "でこの版を起動できません。旧版やほかのアプリが起動していないか確認してください。");
        }
        catch (Exception)
        {
            return Error(silent, 1, "起動できませんでした。ZIPの展開先と既定のブラウザを確認してください。\n" + url + "/");
        }
    }

    private static int Error(bool silent, int code, string message)
    {
        if (!silent) MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        return code;
    }
}
