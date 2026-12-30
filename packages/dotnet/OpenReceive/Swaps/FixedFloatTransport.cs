#nullable enable
using System;
using OpenReceive.Nwc;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using OpenReceive.Support;
using System.Threading;
using System.Threading.Tasks;

namespace OpenReceive.Swaps;

public enum FixedFloatApiErrorKind
{
    /// <summary>The envelope answered with a non-zero <c>code</c>.</summary>
    Api,
    /// <summary>A non-2xx HTTP status other than 429.</summary>
    Http,
    /// <summary>The body was not JSON, or the rates export held no rate at all.</summary>
    InvalidJson,
    /// <summary>No response was received.</summary>
    Network,
    /// <summary>HTTP 429.</summary>
    RateLimited,
    /// <summary>The request timed out.</summary>
    Timeout,
}

/// <summary>A FixedFloat-compatible API call that did not return usable data.</summary>
public sealed class FixedFloatApiException : Exception
{
    public string Path { get; }
    public FixedFloatApiErrorKind Kind { get; }
    public int? Status { get; }
    public string? FixedFloatCode { get; }
    public string? FixedFloatMessage { get; }

    public FixedFloatApiException(
        string path,
        FixedFloatApiErrorKind kind,
        string message,
        int? status = null,
        string? fixedFloatCode = null,
        string? fixedFloatMessage = null,
        Exception? cause = null)
        : base(message, cause)
    {
        Path = path;
        Kind = kind;
        Status = status;
        FixedFloatCode = fixedFloatCode;
        FixedFloatMessage = fixedFloatMessage;
    }
}

/// <summary>
/// Everything that crosses the wire to a FixedFloat-compatible API: the HMAC-signed
/// <c>/api/v2</c> POST, envelope parsing into data or <see cref="FixedFloatApiException"/>,
/// request/response log surfacing, weight-budget reserve / 429 accounting, and the
/// unauthenticated GET for the public XML rates export.
/// </summary>
public sealed class FixedFloatTransport
{
    private static readonly JsonSerializerOptions BodyJsonOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    /// <summary>Most bytes read of one API answer; a longer one is a failed call.</summary>
    public const int MaxAnswerBytes = 4 << 20;
    /// <summary>Most bytes read of the rates export, which lists every pair the provider trades; a longer one is a failed fetch.</summary>
    public const int MaxRatesBytes = 64 << 20;

    /// <summary>Already stripped of trailing slashes; also the origin of the XML rates GET.</summary>
    public string BaseUrl { get; }
    public TimeSpan RequestTimeout { get; }

    private readonly HttpClient _httpClient;
    private readonly string _provider;
    private readonly string _key;
    private readonly byte[] _secret;
    private Action<SwapProviderApiRequestLog>? _apiRequestLogger;
    private Action<SwapProviderApiResponseLog>? _apiResponseLogger;
    private ISwapWeightBudget? _weightBudget;

    public FixedFloatTransport(HttpClient httpClient, string key, string secret, string baseUrl, string provider, TimeSpan requestTimeout)
    {
        _httpClient = httpClient;
        _key = key;
        _secret = Encoding.UTF8.GetBytes(secret);
        BaseUrl = baseUrl.TrimEnd('/');
        _provider = provider;
        RequestTimeout = requestTimeout;
    }

    public void AttachApiRequestLogger(Action<SwapProviderApiRequestLog> log) => _apiRequestLogger = log;
    public void AttachApiResponseLogger(Action<SwapProviderApiResponseLog> log) => _apiResponseLogger = log;
    public void AttachWeightBudget(ISwapWeightBudget budget) => _weightBudget = budget;

    /// <summary>Refuse now when the attached guard would refuse <paramref name="path"/>; uses no budget.</summary>
    public void AssertAvailable(string path) => _weightBudget?.AssertAvailable(path);

    /// <summary>POST <c>{baseUrl}/api/v2/{path}</c> and return the envelope's <c>data</c>.</summary>
    public async Task<JsonNode?> PostAsync(string path, JsonObject body, CancellationToken cancellationToken)
    {
        _weightBudget?.Reserve(path);
        var bodyString = body.ToJsonString(BodyJsonOptions);
        var bodyBytes = Encoding.UTF8.GetBytes(bodyString);
        // Surface every outbound request before the call. The API key and HMAC
        // signature live in headers and are deliberately never logged; the order
        // token (status/refund bodies) is redacted before the entry leaves here.
        LogApiRequest(path, RedactedBodyJson(body));

        HttpResponseMessage? answered = null;
        HttpResponseMessage response;
        string text;
        bool redirected;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, $"{BaseUrl}/api/v2/{path}");
            var asked = request.RequestUri;
            request.Content = new ByteArrayContent(bodyBytes);
            request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "UTF-8" };
            // Accept is required: FixedFloat's own host answers 403 with an HTML
            // page to a request that carries none, and HttpClient adds none of its own.
            request.Headers.Accept.ParseAdd("application/json");
            request.Headers.TryAddWithoutValidation("X-API-KEY", _key);
            request.Headers.TryAddWithoutValidation("X-API-SIGN", Sign(bodyBytes));
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(RequestTimeout);
            response = answered = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
            redirected = FollowedRedirect(request, response, asked);
            text = redirected ? "" : await BoundedBody.ReadTextAsync(response, MaxAnswerBytes, timeout.Token).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            // Only the headers were read: an answer that is given up on is closed here.
            answered?.Dispose();
            if (error is OperationCanceledException && cancellationToken.IsCancellationRequested) throw;
            var apiError = FromTransportError(path, error);
            LogApiResponse(path, 0, false, null, apiError.Message);
            throw apiError;
        }

        using (response)
        {
            if (redirected)
            {
                var message = $"FixedFloat {path} was redirected and the HTTP client followed it. {FollowedRedirectAdvice}";
                LogApiResponse(path, 0, false, null, message);
                throw new FixedFloatApiException(path, FixedFloatApiErrorKind.Http, message);
            }
            var status = (int)response.StatusCode;
            JsonObject envelope;
            try
            {
                envelope = text.Length == 0 ? new JsonObject() : FixedFloatFields.ObjectOrEmpty(JsonNode.Parse(text));
            }
            catch (JsonException error)
            {
                var message = $"FixedFloat {path} returned invalid JSON.";
                LogApiResponse(path, status, false, null, message);
                throw new FixedFloatApiException(path, FixedFloatApiErrorKind.InvalidJson, message, status, cause: error);
            }
            var code = envelope["code"];
            var msg = envelope["msg"];
            var codeText = FixedFloatFields.OptionalCoercedString(code) ?? (code is null ? null : code.ToJsonString());
            var msgText = FixedFloatFields.OptionalCoercedString(msg);
            LogApiResponse(path, status, response.IsSuccessStatusCode, codeText, msgText);
            if (!response.IsSuccessStatusCode)
            {
                var rateLimited = response.StatusCode == HttpStatusCode.TooManyRequests;
                if (rateLimited) _weightBudget?.MarkRateLimited(path, ReadRetryAfterSeconds(response, envelope["data"]));
                throw new FixedFloatApiException(
                    path,
                    rateLimited ? FixedFloatApiErrorKind.RateLimited : FixedFloatApiErrorKind.Http,
                    msgText is null
                        ? $"FixedFloat {path} failed with HTTP {status}."
                        : $"FixedFloat {path} failed with HTTP {status}: {msgText}",
                    status,
                    fixedFloatMessage: msgText);
            }
            if (!IsZero(code))
            {
                throw new FixedFloatApiException(
                    path,
                    FixedFloatApiErrorKind.Api,
                    msg is JsonValue && msg.GetValueKind() == JsonValueKind.String ? msg.GetValue<string>() : $"FixedFloat {path} failed.",
                    fixedFloatCode: codeText,
                    fixedFloatMessage: msgText);
            }
            return envelope["data"];
        }
    }

    /// <summary>
    /// GET <c>{baseUrl}{absolutePath}</c> as text (the public XML rates export). A failure is a
    /// provider failure like one of the signed calls, so the swap routes answer it with the 503
    /// they declare, not a 500. Without its rates the provider cannot be reached for a quote,
    /// whatever stopped the feed: no connection, no answer in time, or an error page (the Go
    /// and Ruby clients rule the same). So every failure here is of a kind that classifies as
    /// unreachable, and carries its HTTP status in the message only.
    /// </summary>
    public async Task<string> GetTextAsync(string absolutePath, CancellationToken cancellationToken)
    {
        var name = absolutePath[(absolutePath.LastIndexOf('/') + 1)..];
        var path = absolutePath.TrimStart('/');
        HttpResponseMessage response;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, $"{BaseUrl}{absolutePath}");
            var asked = request.RequestUri;
            request.Headers.TryAddWithoutValidation("Accept", "application/xml, text/xml, */*");
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(RequestTimeout);
            response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token).ConfigureAwait(false);
            using (response)
            {
                if (FollowedRedirect(request, response, asked))
                {
                    throw new FixedFloatApiException(path, FixedFloatApiErrorKind.Network, $"FixedFloat rates {name} was redirected and the HTTP client followed it. {FollowedRedirectAdvice}");
                }
                if (!response.IsSuccessStatusCode)
                {
                    throw new FixedFloatApiException(path, FixedFloatApiErrorKind.Network, $"FixedFloat rates {name} failed with HTTP {(int)response.StatusCode}.");
                }
                return await BoundedBody.ReadTextAsync(response, MaxRatesBytes, timeout.Token).ConfigureAwait(false);
            }
        }
        catch (Exception error) when (error is not FixedFloatApiException &&
                                      (error is not OperationCanceledException || !cancellationToken.IsCancellationRequested))
        {
            var timedOut = IsTimeout(error);
            throw new FixedFloatApiException(
                path,
                timedOut ? FixedFloatApiErrorKind.Timeout : FixedFloatApiErrorKind.Network,
                timedOut
                    ? $"FixedFloat rates {name} request timed out."
                    : $"FixedFloat rates {name} request failed before a response was received.",
                cause: error);
        }
    }

    public void LogApiRequest(string path, string? bodyJson = null) =>
        _apiRequestLogger?.Invoke(new SwapProviderApiRequestLog(_provider, path, bodyJson));

    public void LogApiResponse(string path, int status, bool ok, string? code, string? message) =>
        _apiResponseLogger?.Invoke(new SwapProviderApiResponseLog(_provider, path, status, ok, code is null ? null : SecretSafeDiagnostics.Text(code), message is null ? null : SecretSafeDiagnostics.Text(message)));

    private static string RedactedBodyJson(JsonObject body)
    {
        return SecretSafeDiagnostics.Project(body)!.ToJsonString(BodyJsonOptions);
    }

    private string Sign(byte[] bodyBytes) =>
        Convert.ToHexString(HMACSHA256.HashData(_secret, bodyBytes)).ToLowerInvariant();

    private static bool IsZero(JsonNode? code)
    {
        if (code is not JsonValue value) return false;
        if (value.TryGetValue<JsonElement>(out var element))
        {
            return element.ValueKind == JsonValueKind.Number && element.TryGetDouble(out var real) && real == 0;
        }
        if (value.TryGetValue<int>(out var i)) return i == 0;
        if (value.TryGetValue<long>(out var l)) return l == 0;
        if (value.TryGetValue<double>(out var d)) return d == 0;
        if (value.TryGetValue<decimal>(out var m)) return m == 0;
        return false;
    }

    /// <summary>
    /// How long a 429 asks the caller to wait: the <c>Retry-After</c> header in whole
    /// seconds, else a positive <c>retry_after</c> number in the response data. Null when
    /// the provider named no wait.
    /// </summary>
    private static double? ReadRetryAfterSeconds(HttpResponseMessage response, JsonNode? data)
    {
        // The header as it was sent: an HTTP date, or anything else that is not digits
        // only, is not a wait in seconds.
        if (response.Headers.NonValidated.TryGetValues("Retry-After", out var values))
        {
            var header = values.ToString().Trim();
            if (header.Length is >= 1 and <= 9 && header.AsSpan().IndexOfAnyExceptInRange('0', '9') < 0)
            {
                return int.Parse(header, NumberStyles.None, CultureInfo.InvariantCulture);
            }
        }
        if (data is not JsonObject record || record["retry_after"] is not JsonValue value ||
            value.GetValueKind() != JsonValueKind.Number)
        {
            return null;
        }
        return value.TryGetValue<double>(out var seconds) && double.IsFinite(seconds) && seconds > 0 ? seconds : null;
    }

    private const string FollowedRedirectAdvice =
        "The answer was not read. Give OpenReceive an HttpClient whose handler has AllowAutoRedirect = false.";

    /// <summary>
    /// Whether the answer came from another address than the one asked. A swap provider call
    /// never follows a redirect, and the engine's own clients are built not to; but a host can
    /// hand in an HttpClient, and following happens inside its handler, where nothing here can
    /// stop it. A handler that followed leaves the last address of the chain on the request it
    /// answers with, so the answer of that other address is refused instead of being read as
    /// the provider's.
    /// </summary>
    private static bool FollowedRedirect(HttpRequestMessage request, HttpResponseMessage response, Uri? asked) =>
        request.RequestUri != asked || (response.RequestMessage?.RequestUri is { } answered && answered != asked);

    private static bool IsTimeout(Exception error) =>
        error is OperationCanceledException ||
        error is TimeoutException ||
        error.InnerException is TimeoutException;

    private static FixedFloatApiException FromTransportError(string path, Exception error)
    {
        var timedOut = IsTimeout(error);
        return new FixedFloatApiException(
            path,
            timedOut ? FixedFloatApiErrorKind.Timeout : FixedFloatApiErrorKind.Network,
            timedOut
                ? $"FixedFloat {path} request timed out."
                : $"FixedFloat {path} request failed before a response was received.",
            cause: error);
    }
}
