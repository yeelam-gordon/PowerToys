// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using CommunityToolkit.WinUI.Controls;
using ManagedCommon;
using Microsoft.UI.Xaml.Controls;

namespace Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;

internal sealed partial class ImageProvider : IImageProvider
{
    private readonly CompositeImageSourceProvider _compositeProvider;

    public ImageProvider()
        : this(allowLocalImages: true)
    {
    }

    internal ImageProvider(bool allowLocalImages)
    {
        _compositeProvider = new(
            allowLocalImages,
            new HttpImageSourceProvider(),
            new LocalImageSourceProvider(),
            new DataImageSourceProvider());
    }

    public async Task<Image> GetImage(string url)
    {
        if (!_compositeProvider.IsAllowed(url))
        {
            return new Image();
        }

        try
        {
            ImageSourceFactory.Initialize();

            var imageSource = await _compositeProvider.GetImageSource(url);
            return RtbInlineImageFactory.Create(imageSource.ImageSource, new RtbInlineImageFactory.InlineImageOptions
            {
                DownscaleOnly = imageSource.Hints.DownscaleOnly ?? true,
                FitColumnWidth = imageSource.Hints.FitMode == "fit",
                MaxWidthDip = imageSource.Hints.MaxPixelWidth,
                MaxHeightDip = imageSource.Hints.MaxPixelHeight,
                WidthDip = imageSource.Hints.DesiredPixelWidth,
                HeightDip = imageSource.Hints.DesiredPixelHeight,
            });
        }
        catch (Exception ex)
        {
            Logger.LogError($"Failed to provide an image from URI '{url}'", ex);
            return new Image();
        }
    }

    public bool ShouldUseThisProvider(string url)
    {
        // Declining a URL delegates it to the Markdown renderer's fallback loader.
        // Own every request, including blocked and unsupported sources.
        return true;
    }
}
