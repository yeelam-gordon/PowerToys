// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

namespace Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;

internal sealed partial class CompositeImageSourceProvider(bool allowLocalImages, params IImageSourceProvider[] imageProviders) : IImageSourceProvider
{
    public bool IsAllowed(string url) => allowLocalImages ||
        (Uri.TryCreate(url, UriKind.Absolute, out var uri) &&
            uri.Scheme is "http" or "https" or "data");

    public Task<ImageSourceInfo> GetImageSource(string url)
    {
        // Check before even probing a provider: a probe need not be free of I/O.
        if (!IsAllowed(url))
        {
            throw new NotSupportedException("This image source is not allowed for this content.");
        }

        var provider = imageProviders.FirstOrDefault(p => p.ShouldUseThisProvider(url));
        if (provider == null)
        {
            throw new NotSupportedException($"No image provider found for URL: {url}");
        }

        return provider.GetImageSource(url);
    }

    public bool ShouldUseThisProvider(string url)
    {
        return IsAllowed(url) && imageProviders.Any(provider => provider.ShouldUseThisProvider(url));
    }
}
