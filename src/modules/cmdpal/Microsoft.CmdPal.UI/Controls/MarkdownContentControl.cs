// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using CommunityToolkit.WinUI.Controls;
using Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;
using Microsoft.CmdPal.UI.ViewModels;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Microsoft.CmdPal.UI.Controls;

/// <summary>
/// Keeps each Markdown document and its image policy together when a view is reused.
/// </summary>
public sealed partial class MarkdownContentControl : ContentControl
{
    public static readonly DependencyProperty SourceProperty =
        DependencyProperty.Register(nameof(Source), typeof(ExtensionObjectViewModel), typeof(MarkdownContentControl), new PropertyMetadata(null, OnPresentationChanged));

    public static readonly DependencyProperty BodyProperty =
        DependencyProperty.Register(nameof(Body), typeof(string), typeof(MarkdownContentControl), new PropertyMetadata(string.Empty, OnPresentationChanged));

    public static readonly DependencyProperty ThemesProperty =
        DependencyProperty.Register(nameof(Themes), typeof(MarkdownThemes), typeof(MarkdownContentControl), new PropertyMetadata(null, OnPresentationChanged));

    public static readonly DependencyProperty UseEmphasisExtrasProperty =
        DependencyProperty.Register(nameof(UseEmphasisExtras), typeof(bool), typeof(MarkdownContentControl), new PropertyMetadata(false, OnPresentationChanged));

    public static readonly DependencyProperty UsePipeTablesProperty =
        DependencyProperty.Register(nameof(UsePipeTables), typeof(bool), typeof(MarkdownContentControl), new PropertyMetadata(false, OnPresentationChanged));

    public ExtensionObjectViewModel? Source
    {
        get => (ExtensionObjectViewModel?)GetValue(SourceProperty);
        set => SetValue(SourceProperty, value);
    }

    public MarkdownThemes? Themes
    {
        get => (MarkdownThemes?)GetValue(ThemesProperty);
        set => SetValue(ThemesProperty, value);
    }

    public string Body
    {
        get => (string)GetValue(BodyProperty);
        set => SetValue(BodyProperty, value);
    }

    public bool UseEmphasisExtras
    {
        get => (bool)GetValue(UseEmphasisExtrasProperty);
        set => SetValue(UseEmphasisExtrasProperty, value);
    }

    public bool UsePipeTables
    {
        get => (bool)GetValue(UsePipeTablesProperty);
        set => SetValue(UsePipeTablesProperty, value);
    }

    public MarkdownContentControl()
    {
        HorizontalContentAlignment = HorizontalAlignment.Stretch;
        IsTabStop = false;
    }

    private static void OnPresentationChanged(DependencyObject d, DependencyPropertyChangedEventArgs e) =>
        ((MarkdownContentControl)d).Render();

    private void Render()
    {
        var source = Source;
        var body = source switch
        {
            DetailsViewModel details => details.Body,
            ContentMarkdownViewModel markdown => markdown.Body,
            _ => null,
        };

        // Let the owning XAML binding track Body across unload/reload. Source and
        // Body bindings can update in either order; never render another source's
        // text using the previous source's image policy.
        if (body is null || !string.Equals(body, Body, StringComparison.Ordinal))
        {
            Content = null;
            return;
        }

        var providerId = source!.PageContext.TryGetTarget(out var context) ? context.ProviderContext.ProviderId : null;

        // A fresh renderer also isolates its loaded-image state. Set the immutable
        // policy before Text; changing Config alone does not rerender existing text.
        Content = new MarkdownTextBlock
        {
            Config = new MarkdownConfig
            {
                Themes = Themes ?? new MarkdownThemes(),
                ImageProvider = new ImageProvider(MarkdownSourcePolicy.AllowsLocalImages(providerId)),
            },
            UseEmphasisExtras = UseEmphasisExtras,
            UsePipeTables = UsePipeTables,
            Text = body,
        };
    }
}
