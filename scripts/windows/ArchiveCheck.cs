using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

public static class AtlasDeskArchiveCheck
{
    static readonly string[] Required = {
        "AtlasDesk.exe", "AtlasDesk.Cli.exe", "AtlasDesk.exe.config",
        "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
        "WebView2Loader.dll", "WEBVIEW2-SDK-LICENSE.txt", "WEBVIEW2-SDK-NOTICE.txt",
        "runtime/node.exe", "runtime/LICENSE.txt", "LICENSE", "MARKDOWN-THEME-LICENSE.txt",
        "README.txt", "BUILD-INFO.json", "frontend/package.json", "frontend/dist/index.html",
        "server/package.json", "server/dist/main.js", "server/dist/mcp/main.js",
        "node_modules/@atlasdesk/shared/package.json", "node_modules/@atlasdesk/shared/dist/index.js"
    };

    static readonly Regex PrivatePath = new Regex(
        @"(?:^|/)(?:AtlasDesk-Data|Board|Inbox|backups|agent-attachments|atlasdesk-agent-[^/]+|agent-access|\.atlasdesk[^/]*|\.git|\.codex|\.npmrc|\.pnpm[^/]*|\.modules\.yaml|\.bin|\.env(?:\.[^/]*)?)(?:/|$)|(?:^|/)(?:board\.json(?:\.bak)?|agent-access\.json|credentials\.json|backup-settings\.json|external-tools\.json|mcp\.json|startup\.log)$|\.(?:pfx|p12|key|log|zip|7z|tgz|tar)$",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static readonly Regex Notes = new Regex(@"^RELEASE_v[0-9A-Za-z.+-]+\.md$");
    static readonly string[] Trees = { "node_modules/", "frontend/dist/", "server/dist/" };
    static readonly Regex UserPath = new Regex(
        @"[a-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+(?!\.\.\.[\\/])[^\\/""'<>:\r\n\x00]{1,128}[\\/]",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static readonly Regex PrivateKey = new Regex(
        @"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/]{24}");
    // This locked upstream native PDF dependency contains public Cargo/CI
    // source paths. Allow only its exact bytes; our own build roots and private
    // key patterns are still checked, as they are for every member.
    const string Skia = "node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node";
    const string SkiaHash = "6A158C616AA57A0FCD3B60E9E7B883EF0E67AF1265947D37040E9E170A6951EA";
    static readonly uint[] CrcTable = Enumerable.Range(0, 256).Select(i => {
        uint c = (uint)i;
        for (int j = 0; j < 8; j++) c = (c & 1) != 0 ? 0xedb88320u ^ (c >> 1) : c >> 1;
        return c;
    }).ToArray();

    public static int Check(string archive, bool portable, string stage, string[] builderRoots)
    {
        string[] roots = builderRoots.Where(p => !String.IsNullOrWhiteSpace(p))
            .SelectMany(p => new[] { p, p.Replace('\\', '/'), p.Replace("\\", "\\\\"), Uri.EscapeDataString(p) })
            .Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        int overlap = Math.Max(2048, roots.Select(p => p.Length * 4).DefaultIfEmpty(0).Max());
        if (overlap > 32768) throw new InvalidDataException("Build path too long for ZIP audit.");
        byte[] buffer = new byte[128 * 1024 + overlap];
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var files = new HashSet<string>(StringComparer.Ordinal);
        using (var zip = ZipFile.OpenRead(archive))
        {
            foreach (var entry in zip.Entries)
            {
                string name = entry.FullName;
                bool directory = name.EndsWith("/", StringComparison.Ordinal);
                string key = directory ? name.Substring(0, name.Length - 1) : name;
                if (!names.Add(key) || key.IndexOfAny(new[] { '\\', ':', '\r', '\n', '\0' }) >= 0 ||
                    key.Split('/').Any(p => p.Length == 0 || p == "." || p == ".." || p.EndsWith(".") || p.EndsWith(" ")))
                    throw new InvalidDataException("Unsafe or duplicate ZIP member.");
                if (((entry.ExternalAttributes >> 16) & 0xf000) == 0xa000 ||
                    (entry.ExternalAttributes & (int)FileAttributes.ReparsePoint) != 0 ||
                    PrivatePath.IsMatch(key))
                    throw new InvalidDataException("Disallowed ZIP member: " + key);
                bool inTree = Trees.Any(prefix => name.StartsWith(prefix, StringComparison.Ordinal));
                bool allowedDirectory = directory &&
                    new[] { "runtime/", "server/", "frontend/" }.Contains(name);
                if (!inTree && !allowedDirectory && !Required.Contains(key) && !Notes.IsMatch(key) &&
                    !(key == "portable.flag" && portable))
                    throw new InvalidDataException("Unexpected ZIP member: " + key);
                if (directory)
                {
                    if (entry.Length != 0) throw new InvalidDataException("ZIP directory contains data.");
                    continue;
                }
                if (key.StartsWith("server/dist/", StringComparison.Ordinal) &&
                    !Regex.IsMatch(key, @"(?:\.(?:js|mjs|cjs|map)|\.d\.ts)$"))
                    throw new InvalidDataException("Unexpected server build file: " + key);
                if (entry.Length == 0 && Required.Contains(key))
                    throw new InvalidDataException("Empty required ZIP member: " + key);
                if (HasBuilderPathOrKey(name, roots) || UserPath.IsMatch(name))
                    throw new InvalidDataException("Possible private data in a ZIP member name.");
                files.Add(key);
                using (var stream = entry.Open())
                using (var hash = String.IsNullOrEmpty(stage) && key != Skia ? null : IncrementalHash.CreateHash(HashAlgorithmName.SHA256))
                {
                    uint crc = UInt32.MaxValue;
                    long length = 0;
                    bool upstreamPath = false;
                    int tail = 0, read;
                    while ((read = stream.Read(buffer, tail, buffer.Length - tail)) > 0)
                    {
                        for (int i = tail; i < tail + read; i++)
                            crc = CrcTable[(byte)(crc ^ buffer[i])] ^ (crc >> 8);
                        hash?.AppendData(buffer, tail, read);
                        length += read;
                        int count = tail + read;
                        foreach (string text in Decode(buffer, count))
                        {
                            if (HasBuilderPathOrKey(text, roots))
                                throw new InvalidDataException("Possible private content in ZIP member: " + key);
                            if (UserPath.IsMatch(text))
                            {
                                if (key != Skia)
                                    throw new InvalidDataException("Possible private content in ZIP member: " + key);
                                upstreamPath = true;
                            }
                        }
                        tail = Math.Min(overlap, count);
                        Buffer.BlockCopy(buffer, count - tail, buffer, 0, tail);
                    }
                    if (length != entry.Length || (crc ^ UInt32.MaxValue) != entry.Crc32)
                        throw new InvalidDataException("ZIP member failed its length/CRC check: " + key);
                    byte[] digest = hash?.GetHashAndReset();
                    if (upstreamPath && Convert.ToHexString(digest) != SkiaHash)
                        throw new InvalidDataException("Possible private content in non-matching vendor binary: " + key);
                    if (!String.IsNullOrEmpty(stage))
                    {
                        using var original = File.OpenRead(Path.Combine(stage, key));
                        if (!digest.SequenceEqual(SHA256.HashData(original)))
                            throw new InvalidDataException("ZIP member differs from clean staging: " + key);
                    }
                }
            }
        }
        foreach (var required in Required)
            if (!files.Contains(required)) throw new InvalidDataException("Missing ZIP member: " + required);
        if (!files.Any(name => Notes.IsMatch(name)))
            throw new InvalidDataException("Missing versioned package notes.");
        if (portable != files.Contains("portable.flag") ||
            !files.Any(p => p.StartsWith("frontend/dist/assets/") && p.EndsWith(".js")))
            throw new InvalidDataException("Missing portable flag or Vite entry assets.");
        if (!String.IsNullOrEmpty(stage))
        {
            var staged = Directory.EnumerateFiles(stage, "*", SearchOption.AllDirectories)
                .Select(p => Path.GetRelativePath(stage, p).Replace('\\', '/'));
            if (!files.SetEquals(staged))
                throw new InvalidDataException("ZIP file inventory differs from clean staging.");
        }
        return files.Count;
    }

    static bool HasBuilderPathOrKey(string text, string[] roots) =>
        roots.Any(path => text.IndexOf(path, StringComparison.OrdinalIgnoreCase) >= 0) ||
        PrivateKey.IsMatch(text);

    // A path separator or key delimiter beside a NUL can mark UTF-16 in binary.
    static IEnumerable<string> Decode(byte[] buffer, int count)
    {
        yield return Encoding.UTF8.GetString(buffer, 0, count);
        bool wide = false;
        for (int i = 0; i + 1 < count && !wide; i++)
            wide = (buffer[i] == 0 && (buffer[i + 1] == '\\' || buffer[i + 1] == '/' || buffer[i + 1] == '-')) ||
                (buffer[i + 1] == 0 && (buffer[i] == '\\' || buffer[i] == '/' || buffer[i] == '-'));
        if (!wide) yield break;
        for (int offset = 0; offset < 2 && offset < count; offset++)
        {
            yield return Encoding.Unicode.GetString(buffer, offset, (count - offset) & ~1);
            yield return Encoding.BigEndianUnicode.GetString(buffer, offset, (count - offset) & ~1);
        }
    }
}
