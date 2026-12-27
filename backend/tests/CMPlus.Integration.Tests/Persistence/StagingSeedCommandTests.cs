using CMPlus.Infrastructure.Auth;
using CMPlus.Infrastructure.Persistence;
using CMPlus.Infrastructure.Persistence.Seed;
using Microsoft.EntityFrameworkCore;

namespace CMPlus.Integration.Tests.Persistence;

/// <summary>
/// The staging seed must never create an account that the public development password opens, and must
/// never run outside Staging. The run against a real SQL Server is the <c>staging-stack</c> job of
/// <c>ci.yml</c> (<c>deploy/check-stack.sh</c>), which signs in with an account it created.
/// </summary>
public class StagingSeedCommandTests
{
    private const string Connection = "Server=never-contacted";
    private static string LongEnough => new('x', StagingSeedCommand.MinimumPasswordLength);

    private static async Task<(int ExitCode, string Output)> RunAsync(Dictionary<string, string?> variables)
    {
        await using var output = new StringWriter();
        var exitCode = await StagingSeedCommand.RunAsync(name => variables.GetValueOrDefault(name), output);
        return (exitCode, output.ToString());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    public async Task Without_A_Password_It_Does_Nothing_And_Succeeds(string? password)
    {
        // Production too: a stack that never asked for accounts must deploy.
        var (exitCode, output) = await RunAsync(new()
        {
            [StagingSeedCommand.EnvironmentVariable] = "Production",
            [StagingSeedCommand.PasswordVariable] = password,
        });

        Assert.Equal(0, exitCode);
        Assert.Contains("no accounts were created", output);
    }

    [Theory]
    [InlineData("Production")]
    [InlineData("Development")]
    [InlineData("staging")]
    [InlineData("")]
    [InlineData(null)]
    public async Task It_Refuses_Every_Environment_But_Staging(string? environment)
    {
        var (exitCode, output) = await RunAsync(new()
        {
            [StagingSeedCommand.EnvironmentVariable] = environment,
            [StagingSeedCommand.ConnectionVariable] = Connection,
            [StagingSeedCommand.PasswordVariable] = LongEnough,
        });

        Assert.Equal(1, exitCode);
        Assert.Contains("Nothing was seeded", output);
        Assert.DoesNotContain(LongEnough, output);
    }

    [Fact]
    public void It_Refuses_The_Public_Development_Password_In_Any_Casing_And_A_Short_One()
    {
        string? Refusal(string password) =>
            StagingSeedCommand.Refusal(StagingSeedCommand.RequiredEnvironment, Connection, password);

        Assert.NotNull(Refusal(DevDataSeeder.DevSeedPassword));
        Assert.NotNull(Refusal(DevDataSeeder.DevSeedPassword.ToUpperInvariant()));
        Assert.NotNull(Refusal($" {DevDataSeeder.DevSeedPassword} "));
        Assert.NotNull(Refusal(LongEnough[1..]));
        Assert.Null(Refusal(LongEnough));
    }

    [Fact]
    public async Task Seeded_Accounts_Open_With_The_Given_Password_And_Not_With_The_Development_One()
    {
        var tenantContext = new SeedTenantContext();
        var options = new DbContextOptionsBuilder<CmPlusDbContext>()
            .UseInMemoryDatabase(Guid.NewGuid().ToString()).Options;
        await using var context = new CmPlusDbContext(options, tenantContext);

        await DevDataSeeder.SeedAsync(context, tenantContext, new Pbkdf2PasswordHasher(), LongEnough);

        var hasher = new Pbkdf2PasswordHasher();
        var hashes = await context.Users.IgnoreQueryFilters().Select(user => user.PasswordHash).ToListAsync();
        Assert.Equal(14, hashes.Count);
        Assert.All(hashes, hash =>
        {
            Assert.True(hasher.Verify(hash, LongEnough));
            Assert.False(hasher.Verify(hash, DevDataSeeder.DevSeedPassword));
        });
    }
}
