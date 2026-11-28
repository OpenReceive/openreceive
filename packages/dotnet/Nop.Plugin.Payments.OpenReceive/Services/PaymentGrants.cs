using System.Globalization;
using System.Security.Cryptography;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.Http;

namespace Nop.Plugin.Payments.OpenReceive.Services;

/// <summary>
/// The orders this browser may pay without being their customer: the pay page link carries
/// the order's GUID (nopCommerce's own unguessable order key), and opening it records the
/// order id in a data-protected, HTTP-only cookie. The checkout's JSON requests then name
/// the order by id; <see cref="StoreHost.AuthorizeAsync"/> accepts the order's own customer
/// (signed in, or the guest whose cookie placed it) or a browser holding this grant.
/// </summary>
public sealed class PaymentGrants
{
    /// <summary>The most recent orders kept; an older one asks for its link again.</summary>
    public const int MaxOrders = 20;

    private readonly IDataProtector _protector;

    public PaymentGrants(IDataProtectionProvider provider)
    {
        _protector = provider.CreateProtector(OpenReceiveDefaults.GrantsPurpose);
    }

    /// <summary>The order ids in a cookie value; an absent, tampered or foreign cookie grants nothing.</summary>
    public IReadOnlyList<int> Read(string? cookie)
    {
        if (string.IsNullOrEmpty(cookie)) return Array.Empty<int>();
        string plain;
        try
        {
            plain = _protector.Unprotect(cookie);
        }
        catch (CryptographicException)
        {
            return Array.Empty<int>();
        }
        var ids = new List<int>();
        foreach (var part in plain.Split(',', StringSplitOptions.RemoveEmptyEntries))
        {
            if (OrderRules.OrderId(part) is { } id && !ids.Contains(id)) ids.Add(id);
        }
        return ids;
    }

    /// <summary>The cookie value with <paramref name="orderId"/> added as the most recent order.</summary>
    public string Add(string? cookie, int orderId)
    {
        var ids = Read(cookie).Where(id => id != orderId).Append(orderId).TakeLast(MaxOrders);
        return _protector.Protect(string.Join(',', ids.Select(id => id.ToString(CultureInfo.InvariantCulture))));
    }

    public bool Allows(HttpContext context, int orderId) =>
        Read(context.Request.Cookies[OpenReceiveDefaults.GrantsCookie]).Contains(orderId);

    /// <summary>Records the grant on the response (the pay page calls this).</summary>
    public void Grant(HttpContext context, int orderId)
    {
        context.Response.Cookies.Append(OpenReceiveDefaults.GrantsCookie, Add(context.Request.Cookies[OpenReceiveDefaults.GrantsCookie], orderId), new CookieOptions
        {
            HttpOnly = true,
            Secure = context.Request.IsHttps,
            SameSite = SameSiteMode.Lax,
            Path = "/",
            Expires = DateTimeOffset.UtcNow.AddDays(30),
            IsEssential = true,
        });
    }
}
