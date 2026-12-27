using System.Text.Json;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Diagnostics.HealthChecks;

namespace CMPlus.WebApi.HealthChecks;

/// <summary>
/// The body of <c>/health/ready</c>: <c>{"status":"Healthy","version":"sha-…"}</c>. The deployment
/// pipeline (<c>deploy/portainer.mjs wait-healthy</c>) waits for the version it just deployed, because
/// a 200 from whichever version happens to be running proves nothing about the new one.
///
/// <para>The endpoint is anonymous, so the body is only these two fields: no check names, descriptions
/// or exceptions. The HTTP status code is still the framework's own (503 when unhealthy).</para>
/// </summary>
public static class ReadinessResponseWriter
{
    /// <summary>Set by <c>infra/docker/api.Dockerfile</c> from the <c>APP_VERSION</c> build argument.</summary>
    public const string VersionKey = "APP_VERSION";

    /// <summary>Reported by a build that was given no version, such as a local one. No release tag looks like it.</summary>
    public const string UnknownVersion = "dev";

    public static HealthCheckOptions CreateOptions(IConfiguration configuration)
    {
        var configured = configuration[VersionKey];
        var version = string.IsNullOrWhiteSpace(configured) ? UnknownVersion : configured.Trim();

        return new HealthCheckOptions
        {
            Predicate = _ => true,
            ResponseWriter = (context, report) => WriteAsync(context, report, version),
        };
    }

    public static Task WriteAsync(HttpContext context, HealthReport report, string version)
    {
        context.Response.ContentType = "application/json; charset=utf-8";
        return context.Response.WriteAsync(
            JsonSerializer.Serialize(new { status = report.Status.ToString(), version }),
            context.RequestAborted);
    }
}
