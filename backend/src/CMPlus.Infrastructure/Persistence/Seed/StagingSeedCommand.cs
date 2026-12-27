using Microsoft.EntityFrameworkCore;

namespace CMPlus.Infrastructure.Persistence.Seed;

/// <summary>
/// Creates the UAT accounts of a staging database: the two tenants, one user per role and one project
/// each of <see cref="DevDataSeeder"/>, but with a password that comes from the stack's secrets. The API
/// has no endpoint that creates a first tenant or user, so without this nobody could sign in.
///
/// <para>Runs as the one-shot <c>seed</c> service of <c>infra/staging/docker-compose.yml</c> on every
/// deployment. It is safe to repeat: what exists is left as it is, so changing the password setting later
/// does not change the password of an account that was already created.</para>
///
/// <para>Without a password it does nothing. With one it refuses to run anywhere but Staging, and refuses
/// a password that is weak or is the public development one.</para>
/// </summary>
public static class StagingSeedCommand
{
    /// <summary>The command-line argument that selects this command instead of the web host.</summary>
    public const string Name = "seed-staging";

    public const string PasswordVariable = "STAGING_SEED_PASSWORD";
    public const string EnvironmentVariable = "ASPNETCORE_ENVIRONMENT";
    public const string ConnectionVariable = "ConnectionStrings__CmPlusDatabase";
    public const string RequiredEnvironment = "Staging";
    public const int MinimumPasswordLength = 12;

    /// <summary>Why the settings do not allow seeding, or <c>null</c> when they do. The password itself is
    /// never part of the text.</summary>
    public static string? Refusal(string? environment, string? connectionString, string password)
    {
        if (!string.Equals(environment, RequiredEnvironment, StringComparison.Ordinal))
        {
            return $"{EnvironmentVariable} is \"{environment}\", and these accounts are only for \"{RequiredEnvironment}\".";
        }

        if (string.IsNullOrWhiteSpace(connectionString))
        {
            return $"{ConnectionVariable} is not set.";
        }

        if (password.Length < MinimumPasswordLength)
        {
            return $"{PasswordVariable} must have at least {MinimumPasswordLength} characters.";
        }

        // Case and surrounding spaces do not make a published password a secret.
        return string.Equals(password.Trim(), DevDataSeeder.DevSeedPassword, StringComparison.OrdinalIgnoreCase)
            ? $"{PasswordVariable} is the development password, which is public in this repository."
            : null;
    }

    /// <summary>Returns the process exit code: 0 when seeded or nothing was asked for, 1 when refused.</summary>
    public static async Task<int> RunAsync(
        Func<string, string?> readVariable, TextWriter output, CancellationToken cancellationToken = default)
    {
        if (readVariable(PasswordVariable) is not { Length: > 0 } password)
        {
            await output.WriteLineAsync($"{PasswordVariable} is not set: no accounts were created.");
            return 0;
        }

        var connectionString = readVariable(ConnectionVariable);
        if (Refusal(readVariable(EnvironmentVariable), connectionString, password) is { } refusal)
        {
            await output.WriteLineAsync($"Nothing was seeded. {refusal}");
            return 1;
        }

        var tenantContext = new SeedTenantContext();
        var options = new DbContextOptionsBuilder<CmPlusDbContext>().UseSqlServer(connectionString).Options;
        await using var dbContext = new CmPlusDbContext(options, tenantContext);

        var result = await DevDataSeeder.SeedAsync(
            dbContext, tenantContext, passwordHasher: null, password, cancellationToken);
        await output.WriteLineAsync(
            $"Seeded {result.TenantsCreated} tenants, {result.UsersCreated} users and {result.ProjectsCreated} projects. " +
            "Accounts that already existed keep their password.");
        return 0;
    }
}
