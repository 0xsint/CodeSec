using System.IO.Compression;
using System.Text;

namespace CodeSec.Setup;

/// <summary>The app's files, packed behind the installer in the same file: [this program][zip][length of the zip][mark].</summary>
public static class Payload
{
    private static readonly byte[] Mark = Encoding.ASCII.GetBytes("CODESEC-PAYLOAD1");

    /// <summary>Where the zip starts and how long it is; its length is 0 in the uninstaller, which has none.</summary>
    private static (long Start, long Length) Find(Stream s)
    {
        var tail = new byte[8 + Mark.Length];
        if (s.Length < tail.Length) return (s.Length, 0);
        s.Position = s.Length - tail.Length;
        s.ReadExactly(tail);
        var length = BitConverter.ToInt64(tail);
        return tail.AsSpan(8).SequenceEqual(Mark) && length > 0 && length < s.Length ? (s.Length - tail.Length - length, length) : (s.Length, 0);
    }

    public static ZipArchive? Open()
    {
        var s = File.OpenRead(Environment.ProcessPath!);
        var (start, length) = Find(s);
        if (length > 0) return new ZipArchive(new Part(s, start, length), ZipArchiveMode.Read);
        s.Dispose();
        return null;
    }

    /// <summary>This program without the files, which is the uninstaller.</summary>
    public static void CopySelf(string to)
    {
        using var s = File.OpenRead(Environment.ProcessPath!);
        var left = Find(s).Start;
        s.Position = 0;
        using var o = File.Create(to);
        var buffer = new byte[1 << 20];
        while (left > 0) { var n = s.Read(buffer, 0, (int)Math.Min(left, buffer.Length)); if (n == 0) throw new EndOfStreamException(); o.Write(buffer, 0, n); left -= n; }
    }

    /// <summary>Makes the installer from the folder with the app.</summary>
    public static void Pack(string folder, string output)
    {
        CopySelf(output);
        using var o = new FileStream(output, FileMode.Append, FileAccess.Write);
        var start = o.Length;
        using (var zip = new ZipArchive(new Written(o), ZipArchiveMode.Create, true))
            foreach (var f in Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal))
                zip.CreateEntryFromFile(f, Path.GetRelativePath(folder, f).Replace('\\', '/'), f.Contains("server-kit") && Path.GetFileName(f) == "codesec" ? CompressionLevel.Fastest : CompressionLevel.Optimal); // those are compressed already
        o.Flush();
        o.Write(BitConverter.GetBytes(o.Length - start));
        o.Write(Mark);
    }

    /// <summary>Part of a file as a stream of its own.</summary>
    private sealed class Part(Stream s, long start, long length) : Stream
    {
        private long at;
        public override bool CanRead => true;
        public override bool CanSeek => true;
        public override bool CanWrite => false;
        public override long Length => length;
        public override long Position { get => at; set => at = value; }
        public override int Read(byte[] buffer, int offset, int count)
        {
            s.Position = start + at;
            var n = s.Read(buffer, offset, (int)Math.Min(count, Math.Max(0, length - at)));
            at += n;
            return n;
        }
        public override long Seek(long offset, SeekOrigin origin) => at = origin switch { SeekOrigin.Begin => offset, SeekOrigin.Current => at + offset, _ => length + offset };
        public override void Flush() { }
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        protected override void Dispose(bool disposing) { if (disposing) s.Dispose(); base.Dispose(disposing); }
    }
    /// <summary>Without seeking, so that the zip counts its places from its own start.</summary>
    private sealed class Written(Stream s) : Stream
    {
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void Flush() => s.Flush();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => s.Write(buffer, offset, count);
    }
}
