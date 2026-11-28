using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;

namespace Shop.Pages;

/// <summary>The order's own URL. Only the browser that placed the order may open it.</summary>
public sealed class OrderModel(ShopDb db) : PageModel
{
    public Order Order { get; private set; } = null!;

    public async Task<IActionResult> OnGetAsync(string id)
    {
        var order = await db.FindOrderAsync(id, HttpContext.RequestAborted);
        if (order is null || order.Visitor != Visitor.Read(HttpContext)) return NotFound();
        Order = order;
        return Page();
    }
}
