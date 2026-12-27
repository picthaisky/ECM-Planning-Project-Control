using System.Net;
using System.Text.Json;
using CMPlus.Application.Abstractions;
using CMPlus.WebApi.HealthChecks;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace CMPlus.Integration.Tests.WebApi;

/// <summary>
/// S16 deploy-prep / S15-DO-02 gap closure: <c>/health/ready</c> must actually probe the database, so
/// an orchestrator's ingress can tell "API up" from "API up but DB unreachable"; <c>/health/live</c>
/// must NOT depend on the database, or a transient DB outage would get a healthy instance killed.
/// Both endpoints are <c>AllowAnonymous</c>, so no login is needed. The reachable path runs against the
/// factory's real InMemory context (whose <c>CanConnectAsync</c> is true); the unreachable → 503 path
/// substitutes a fake <see cref="IDatabaseConnectivityProbe"/> via <c>WithWebHostBuilder</c> (never
/// touching the shared factory), which is the only way to exercise DB-down without a real database.
/// </summary>
public class HealthCheckEndpointsTests : IClassFixture<CustomWebApplicationFactory>
{
    private readonly CustomWebApplicationFactory _factory;

    public HealthCheckEndpointsTests(CustomWebApplicationFactory factory) => _factory = factory;

    private sealed class FakeProbe(bool canConnect) : IDatabaseConnectivityProbe
    {
        public Task<bool> CanConnectAsync(CancellationToken cancellationToken = default) => Task.FromResult(canConnect);
    }

    private WebApplicationFactory<Program> WithProbe(bool canConnect) =>
        _factory.WithWebHostBuilder(builder =>
            builder.ConfigureServices(services =>
            {
                services.RemoveAll<IDatabaseConnectivityProbe>();
                services.AddScoped<IDatabaseConnectivityProbe>(_ => new FakeProbe(canConnect));
            }));

    [Fact]
    public async Task Ready_Returns_200_When_The_Database_Is_Reachable()
    {
        using var client = _factory.CreateClient(); // real InMemory context → CanConnectAsync is true

        var response = await client.GetAsync("/health/ready");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task Ready_Returns_503_When_The_Database_Is_Not_Reachable()
    {
        using var factory = WithProbe(canConnect: false);
        using var client = factory.CreateClient();

        var response = await client.GetAsync("/health/ready");

        // This is the whole point of the check: an unreachable DB must make readiness fail so traffic
        // is not routed to this instance. Without the DatabaseHealthCheck this returned 200.
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
    }

    [Fact]
    public async Task Live_Returns_200_Even_When_The_Database_Is_Not_Reachable()
    {
        // Liveness must not depend on the database — the DB check is untagged and /health/live runs no
        // checks (Predicate = _ => false), so a DB outage must never turn liveness red.
        using var factory = WithProbe(canConnect: false);
        using var client = factory.CreateClient();

        var response = await client.GetAsync("/health/live");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    /// <summary>The deployment waits for exactly this version (deploy/portainer.mjs wait-healthy), so it
    /// must be in the body whatever the status, and nothing else about the server may be.</summary>
    [Theory]
    [InlineData(true, "Healthy")]
    [InlineData(false, "Unhealthy")]
    public async Task Ready_Names_The_Running_Version_And_Nothing_Else(bool canConnect, string status)
    {
        const string release = "sha-0123456789ab";
        using var factory = WithProbe(canConnect).WithWebHostBuilder(builder =>
            builder.UseSetting(ReadinessResponseWriter.VersionKey, release));
        using var client = factory.CreateClient();

        var response = await client.GetAsync("/health/ready");

        Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal(
            new[] { $"status={status}", $"version={release}" },
            body.RootElement.EnumerateObject().Select(field => $"{field.Name}={field.Value.GetString()}").ToArray());
    }

    [Fact]
    public async Task Ready_Reports_A_Build_Without_A_Version_As_Dev()
    {
        using var factory = _factory.WithWebHostBuilder(builder =>
            builder.UseSetting(ReadinessResponseWriter.VersionKey, " "));
        using var client = factory.CreateClient();

        using var body = JsonDocument.Parse(await client.GetStringAsync("/health/ready"));

        Assert.Equal(ReadinessResponseWriter.UnknownVersion, body.RootElement.GetProperty("version").GetString());
    }
}
