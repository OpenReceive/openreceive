namespace OpenReceive.Support;

/// <summary>
/// An HTTP answer read up to a bound. A swap provider and a price feed are other parties'
/// servers, and HttpClient's own limit on an answer is 2 GB: a broken or hostile one could
/// fill the process's memory with a single answer. The caller sends its request with
/// <see cref="HttpCompletionOption.ResponseHeadersRead"/>, so nothing of the body is read
/// before the bound applies (the Go engine bounds the same reads).
/// </summary>
internal static class BoundedBody
{
    /// <summary>
    /// The body as text. One longer than <paramref name="maxBytes"/> fails with
    /// <see cref="HttpRequestException"/>, as an answer that was cut off does: at once when the
    /// answer declares its length, otherwise when the read passes the bound.
    /// </summary>
    public static async Task<string> ReadTextAsync(HttpResponseMessage response, long maxBytes, CancellationToken cancellationToken)
    {
        await response.Content.LoadIntoBufferAsync(maxBytes, cancellationToken).ConfigureAwait(false);
        return await response.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
    }
}
