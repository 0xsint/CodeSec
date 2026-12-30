using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>The project map, the check of dependencies, and the mistakes in the text that is being typed.</summary>
public sealed partial class Backend
{
    private static readonly string[] Severities = ["critical", "high", "medium", "low"];
    private ScanResult Scanned => open?.Scan ?? throw new CodeSecException("Open a project first.");
    private List<FileCount> FindingsByFile => [.. (open?.Results ?? []).Select(r => new FileCount(r.File, r.Findings.Count, Severities[r.Findings.Min(f => Array.IndexOf(Severities, f.Severity))])).OrderByDescending(f => f.Count)];

    private void Mapping()
    {
        On("project-map", _ => open is { Scan: { } s } o ? new { html = Explain.Html(ProjectMap.Markdown(s.Info, FindingsByFile, o.PortLive)), info = s.Info, portLive = o.PortLive } : null);

        On("check-cves", async a =>
        {
            var deps = Scanned.Info.Deps;
            if (!settings.On("cve", "enableOnline"))
            {
                if ((bool?)a.ElementAtOrDefault(0)?["confirmed"] != true) return new { needsConfirm = true };
                settings.Set("cve", "enableOnline", true);
            }
            var known = Osv.Queryable(deps);
            if (known.Count == 0) return new { html = Explain.Html("No dependencies had a concrete version to check (manifests use ranges), or none were found.") };
            var results = await Osv.Query(known, settings.Text("cve", "endpoint"));
            return new { html = Explain.Html(Osv.Markdown(results, known.Count)), scanned = known.Count, total = results.Sum(r => r.Vulns.Count) };
        });

        On("lint-text", async a =>
        {
            var (rel, text) = (S(a[0]), S(a[1]));
            if (open is null || !settings.On("lint", "enable")) return Array.Empty<Problem>();
            var found = Lint.Check(text, rel, open.Scan?.Godot);
            return found.Count > 0 ? found : (await LintTools.TypeScript(Node, [(rel, rel, text)])).SelectMany(f => f.Problems).ToList();
        });
    }
}
