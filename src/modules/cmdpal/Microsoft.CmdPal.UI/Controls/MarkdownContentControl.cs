// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using System.ComponentModel;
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
        DependencyProperty.Register(nameof(Source), typeof(ExtensionObjectViewModel), typeof(MarkdownContentControl), new PropertyMetadata(null, OnSourceChanged));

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
        Loaded += (_, _) =>
        {
            Subscribe(Source);
            Render();
        };
        Unloaded += (_, _) => Unsubscribe(Source);
    }

    private static void OnSourceChanged(DependencyObject d, DependencyPropertyChangedEventArgs e)
    {
        var control = (MarkdownContentControl)d;
        control.Unsubscribe(e.OldValue as ExtensionObjectViewModel);
        if (control.IsLoaded)
        {
            control.Subscribe(e.NewValue as ExtensionObjectViewModel);
        }

        control.Render();
    }

    private static void OnPresentationChanged(DependencyObject d, DependencyPropertyChangedEventArgs e) =>
        ((MarkdownContentControl)d).Render();

    private void Subscribe(ExtensionObjectViewModel? source)
    {
        Unsubscribe(source);
        if (source is not null)
        {
            source.PropertyChanged += OnSourcePropertyChanged;
        }
    }

    private void Unsubscribe(ExtensionObjectViewModel? source)
    {
        if (source is not null)
        {
            source.PropertyChanged -= OnSourcePropertyChanged;
        }
    }

    private void OnSourcePropertyChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (ReferenceEquals(sender, Source) && (string.IsNullOrEmpty(e.PropertyName) || e.PropertyName == nameof(DetailsViewModel.Body)))
        {
            Render();
        }
    }

    private void Render()
    {
        var source = Source;
        var body = source switch
        {
            DetailsViewModel details => details.Body,
            ContentMarkdownViewModel markdown => markdown.Body,
            _ => null,
        };
        if (body is null)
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
                Themes = Themes ?? MarkdownThemes.Default,
                ImageProvider = new ImageProvider(MarkdownSourcePolicy.AllowsLocalImages(providerId)),
            },
            UseEmphasisExtras = UseEmphasisExtras,
            UsePipeTables = UsePipeTables,
            Text = body,
        };
    }
}
