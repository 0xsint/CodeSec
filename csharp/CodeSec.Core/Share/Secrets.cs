using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Share;

/// <summary>A file or folder as guests see it. V: the version of a file.</summary>
public sealed record SharedNode(string Name, string Path, string Type,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<SharedNode>? Children = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)] bool Secret = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] long? Size = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? V = null);

/// <summary>Which files of a shared project stay with the host. Guests see that they are there, never what is in them, and cannot write or create them.</summary>
/// <param name="rules">The user's own patterns; one that starts with "!" shares what it names after all.</param>
public sealed class Secrets(string root, Func<string[]> rules)
{
    private const string Folders = @"^(?:\.ssh|\.aws|\.azure|\.gcloud|\.gnupg|\.kube|\.docker|\.secrets?|secrets)$";
    private static readonly string Names = $"^(?:{string.Join('|',
        @"\.env(?:[-_.].+)?|\.envrc|.+\.env", // .env, .env.local, prod.env
        @"\.npmrc|\.yarnrc\.yml|\.pypirc|[._]netrc|\.pgpass|pgpass\.conf|\.my\.cnf|\.git-credentials|\.htpasswd|\.dockercfg|\.vault-token|\.terraformrc|\.s3cfg|\.boto",
        @"id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx?|gpg|pgp|ovpn|mobileprovision)",
        @".+\.tfstate|.+\.tfvars(?:\.json)?",
        @"\.?(?:secrets?|credentials?)(?:[-_.][\w-]+)?\.(?:json|ya?ml|toml|ini|xml|txt|cfg|conf|properties|csv)|\.?credentials",
        @"client_secret.*\.json|.*service[-_]?account.*\.json|.*firebase-adminsdk.*\.json",
        @"wp-config\.php|local\.settings\.json")})$";
    // Made to be shared: they show which settings there are, without the values.
    private const string Examples = @"(?:^|[-_.])(?:example|sample|template|dist|defaults?|schema)(?:\.[a-z]+)?$";
    private const string Copy = @"(?:~|\.(?:bak|backup|old|orig|save|copy|tmp|sw[op]|\d+)|[-_ ]copy|\s?\(\d+\))$"; // what editors and people leave behind

    private static bool IsSecret(string name)
    {
        if (name.Has(Folders)) return true;
        var bare = name;
        for (var was = ""; was != bare;) { was = bare; bare = bare.Swap(Copy, "", _ => ""); }
        if (name.Has(@"\.sw[op]$")) bare = bare.Swap(@"^\.(?=\.)", "", _ => ""); // Vim's copy of .env is ..env.swp
        return !bare.Has(Examples) && bare.Has(Names);
    }

    private (string From, List<(bool Share, bool Whole, Regex Fits)> Rules) own = ("", []);
    private List<(bool Share, bool Whole, Regex Fits)> Own()
    {
        var now = rules().Select(r => r.TrimJs().ToLowerInvariant()).Where(r => r is not ("" or "!")).ToList();
        var key = string.Join('\n', now);
        if (key != own.From) own = (key, now.ConvertAll(r =>
        {
            var share = r[0] == '!';
            var glob = r[(share ? 1 : 0)..].Replace('\\', '/').Swap(@"^\.?\/|\/$", "g", _ => "");
            return (share, glob.Contains('/'), Files.Glob(glob));
        }));
        return own.Rules;
    }

    /// <summary>By its path alone, as it is written in the project.</summary>
    public bool Named(string rel)
    {
        var parts = rel.ToLowerInvariant().Split('/', StringSplitOptions.RemoveEmptyEntries);
        var secret = false;
        for (var i = 0; i < parts.Length; i++)
        {
            if (parts[i] == ".git") return true; // has every earlier version, sometimes a password, and programs Git runs
            var sofar = string.Join('/', parts[..(i + 1)]);
            if (IsSecret(parts[i])) secret = true;
            foreach (var r in Own()) if (r.Fits.IsMatch(r.Whole ? sofar : parts[i])) secret = !r.Share;
        }
        return secret;
    }

    /// <summary>For a path that a guest sent: also when it is another way to say it, or a link to it.</summary>
    public bool Hides(string rel)
    {
        if (rel.Contains('\0') || (OperatingSystem.IsWindows() && rel.Contains(':'))) return true; // ".env::$DATA" is .env
        var full = Path.GetFullPath(Path.Combine(root, rel));
        static string Inside(string from, string to) => ProjectFiles.Slashes(Path.GetRelativePath(from, to));
        if (Named(Inside(Path.GetFullPath(root), full))) return true;
        // The part that exists, by its real name: without links, "ENV~1" and dots at the end.
        var (there, rest) = (full, new List<string>());
        while (!ProjectFiles.Exists(there))
        {
            if (Path.GetDirectoryName(there) is not { } up) return true;
            rest.Insert(0, Path.GetFileName(there).TrimEnd('.', ' '));
            there = up;
        }
        string real;
        try { real = Inside(ProjectFiles.Real(root), Path.Combine([ProjectFiles.Real(there), .. rest])); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return true; }
        return real.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(real) || Named(real);
    }

    /// <summary>The project as guests get it: secrets are marked, and folders of them stay closed.</summary>
    public SharedNode Tree(bool versions)
    {
        SharedNode Mark(TreeNode n)
        {
            if (n.Path != "" && Named(n.Path)) return new(n.Name, n.Path, n.Type, n.Type == "dir" ? [] : null, true);
            if (n.Children is not null) return new(n.Name, n.Path, n.Type, n.Children.ConvertAll(Mark));
            var f = new FileInfo(Path.Combine(root, n.Path));
            return versions && f.Exists ? new(n.Name, n.Path, n.Type, null, false, f.Length, $"{f.LastWriteTimeUtc.Ticks}:{f.Length}") : new(n.Name, n.Path, n.Type);
        }
        return Mark(ProjectFiles.Tree(root, _ => false));
    }
    /// <summary>The files guests see the name of, but not the contents.</summary>
    public List<string> List()
    {
        var o = new List<string>();
        void Walk(SharedNode n) { if (n.Secret) o.Add(n.Path + (n.Type == "dir" ? "/" : "")); else n.Children?.ForEach(Walk); }
        Walk(Tree(false));
        return o;
    }
}
