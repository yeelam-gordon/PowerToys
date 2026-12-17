// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Text.Json;
using CommunityToolkit.WinUI.Controls;
using Microsoft.CmdPal.UI.Controls;
using Microsoft.CmdPal.UI.ViewModels;
using Microsoft.CommandPalette.Extensions;
using Microsoft.CommandPalette.Extensions.Toolkit;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using Windows.Graphics;
using Windows.Graphics.Imaging;

namespace Microsoft.CmdPal.UI.ManualTests;

[TestClass]
[DoNotParallelize]
[TestCategory("Manual")]
public sealed partial class MarkdownDetailsViewTests
{
    private static readonly JsonSerializerOptions EvidenceJsonOptions = new() { WriteIndented = true };
    private static DispatcherQueue _dispatcher = null!;
    private static Window _window = null!;

    [ClassInitialize]
    public static async Task Initialize(TestContext context)
    {
        var ready = new TaskCompletionSource<DispatcherQueue>(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            try
            {
                WinRT.ComWrappersSupport.InitializeComWrappers();
                Application.Start(args =>
                {
                    try
                    {
                        var dispatcher = DispatcherQueue.GetForCurrentThread();
                        SynchronizationContext.SetSynchronizationContext(new DispatcherQueueSynchronizationContext(dispatcher));
                        _ = new TestApp();
                        _window = new Window { Title = "CmdPal Markdown safe-fixture result checks" };
                        _window.AppWindow.Resize(new SizeInt32(1100, 760));
                        _window.Activate();
                        ready.SetResult(dispatcher);
                    }
                    catch (Exception ex)
                    {
                        ready.TrySetException(ex);
                    }
                });
            }
            catch (Exception ex)
            {
                ready.TrySetException(ex);
            }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.IsBackground = true;
        thread.Start();
        _dispatcher = await ready.Task.WaitAsync(TimeSpan.FromSeconds(20));
    }

    [ClassCleanup]
    public static Task Cleanup() => _dispatcher is null ? Task.CompletedTask : OnUiThread(() =>
    {
        _window.Content = null;
        _window.AppWindow.Hide();
        return Task.CompletedTask;
    });

    [TestMethod]
    public Task IndependentlyUpdatedSourceAndBodyNeverRenderMismatchedContent() => OnUiThread(() =>
    {
        var trustedContext = new FixtureContext("TrustedFixture");
        var catalogContext = new FixtureContext("WinGet");
        var trusted = new DetailsViewModel(new Details { Body = "**Trusted body**" }, new WeakReference<IPageContext>(trustedContext));
        var catalog = new DetailsViewModel(new Details { Body = "**Catalog body**" }, new WeakReference<IPageContext>(catalogContext));
        trusted.InitializeProperties();
        catalog.InitializeProperties();
        var control = new MarkdownContentControl();
        try
        {
            _window.Content = control;
            control.Body = trusted.Body;
            Assert.IsNull(control.Content);
            control.Source = trusted;
            Assert.AreEqual(trusted.Body, ((MarkdownTextBlock)control.Content).Text);

            control.Body = catalog.Body;
            Assert.IsNull(control.Content, "Body-first transitions must clear the old renderer until Source agrees.");
            control.Source = catalog;
            Assert.AreEqual(catalog.Body, ((MarkdownTextBlock)control.Content).Text);

            control.Source = trusted;
            Assert.IsNull(control.Content, "Source-first transitions must clear the old renderer until Body agrees.");
            control.Body = trusted.Body;
            Assert.AreEqual(trusted.Body, ((MarkdownTextBlock)control.Content).Text);
            control.Source = null;
            Assert.IsNull(control.Content);
        }
        finally
        {
            _window.Content = null;
            trusted.SafeCleanup();
            catalog.SafeCleanup();
            GC.KeepAlive(trustedContext);
            GC.KeepAlive(catalogContext);
        }

        return Task.CompletedTask;
    });

    [TestMethod]
    public Task SelectedResultsKeepMarkdownAndImagePolicyTogether() => OnUiThread(async () =>
    {
        var evidence = Environment.GetEnvironmentVariable("CMDPAL_MARKDOWN_EVIDENCE")
            ?? Path.Combine(Environment.CurrentDirectory, "markdown-details-results");
        Directory.CreateDirectory(evidence);
        var fixturePath = Path.Combine(evidence, "safe-generated-32x24.png");
        await GeneratePngAsync(fixturePath);
        var bytes = await File.ReadAllBytesAsync(fixturePath);
        var fileUrl = new Uri(fixturePath).AbsoluteUri;
        var dataUrl = "data:image/png;base64," + Convert.ToBase64String(bytes);
        await using var server = new LoopbackImageServer(bytes);
        var sameBody = $"## Safe result\n\n**Bold marker** and *italic marker* and `code marker`.\n\n![safe local fixture]({fileUrl})\n\nTail marker";
        var details = new DetailsPane();
        var results = new ListView { DisplayMemberPath = nameof(ListItemViewModel.Title) };
        ListViewModel? activeViewModel = null;
        results.SelectionChanged += (_, _) => activeViewModel?.AcknowledgeSelection(results.SelectedItem as ListItemViewModel);
        var status = new TextBlock { Text = "Starting safe-fixture checks", Margin = new Thickness(12) };
        var root = new Grid
        {
            Padding = new Thickness(16),
            ColumnSpacing = 24,
            Background = new SolidColorBrush(Microsoft.UI.Colors.White),
            RequestedTheme = ElementTheme.Light,
        };
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(340) });
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        Grid.SetColumnSpan(status, 2);
        root.Children.Add(status);
        Grid.SetRow(results, 1);
        root.Children.Add(results);
        var scroller = new ScrollViewer { Content = details };
        Grid.SetColumn(scroller, 1);
        Grid.SetRow(scroller, 1);
        root.Children.Add(scroller);
        _window.Content = root;
        var fixtures = new List<ResultFixture>();
        try
        {
            var trusted = await SelectProviderAsync("TrustedFixture", sameBody, "Trusted local positive control");
            await WaitUntilAsync(() => DecodedImages(details).Any());
            Assert.AreEqual(32, DecodedImages(details).First().PixelWidth);
            AssertFormatting(details);
            await SnapshotAsync("01-trusted-local");

            var catalog = await SelectProviderAsync("WinGet", sameBody, "WinGet same body and URL");
            await AssertNoDecodedImagesAsync("WinGet must not reuse the trusted renderer's loaded local image.");
            AssertFormatting(details);
            await SnapshotAsync("02-winget-same-body");

            results.SelectedItem = catalog.ViewModel.FilteredItems[1];
            await WaitUntilAsync(() => details.Details?.Title == "Second selected result");
            await AssertNoDecodedImagesAsync("Changing the selected result must retain its WinGet image policy.");
            await SnapshotAsync("03-winget-selection");

            catalog.Second.Body = $"## Local-only URL variants\n\n![file URI]({fileUrl})\n\n![drive path]({fixturePath.Replace('\\', '/')})\n\n![package image](ms-appx:///Assets/Icons/ExtensionIconPlaceholder.png)\n\n![appdata image](ms-appdata:///local/does-not-exist-safe-fixture.png)\n\nTail marker";
            var contentMarkdown = new MarkdownContent(sameBody);
            catalog.Second.Content = [contentMarkdown];
            await WaitUntilAsync(() => details.Details?.Content.Count == 1 && All<MarkdownContentControl>(details).Count() >= 2);
            await AssertNoDecodedImagesAsync("WinGet local-only URL variants and Markdown content templates must remain blocked.");
            await SnapshotAsync("03b-winget-local-variants-content");
            catalog.Second.Content = [];

            var remoteBody = $"## Web and inline images\n\n**Bold marker** and *italic marker* and `code marker`.\n\n![loopback web]({server.Url})\n\n![inline data]({dataUrl})\n\nTail marker";
            catalog.Second.Body = remoteBody;
            await WaitUntilAsync(() => details.Details?.Body == remoteBody && DecodedImages(details).Count() >= 2);
            Assert.IsTrue(server.RequestCount > 0, "The web fixture must actually be fetched over loopback HTTP.");
            AssertFormatting(details);
            await SnapshotAsync("04-winget-web-data");

            var missingUrl = new Uri(Path.Combine(evidence, "does-not-exist.png")).AbsoluteUri;
            catalog.Second.Body = $"## Missing image\n\n![missing image]({missingUrl})\n\nText after missing image remains readable.";
            await WaitUntilAsync(() => All<RichTextBlock>(details).Any(t => Text(t).Contains("Text after missing image remains readable.", StringComparison.Ordinal)));
            await AssertNoDecodedImagesAsync("Missing or blocked images must leave no stale image behind.");
            await SnapshotAsync("05-winget-missing");

            BindResults(trusted.ViewModel);
            results.SelectedItem = trusted.ViewModel.FilteredItems[1];
            await WaitUntilAsync(() => details.Details?.Title == "Second selected result" && DecodedImages(details).Any());
            Assert.AreEqual(sameBody, details.Details!.Body);
            AssertFormatting(details);
            await SnapshotAsync("06-trusted-restored");

            trusted.Second.Body = $"## Missing trusted image\n\n![missing image]({missingUrl})\n\nText after missing image remains readable.";
            await WaitUntilAsync(() => details.Details?.Body == trusted.Second.Body);
            await AssertNoDecodedImagesAsync("A failed trusted local load must not retain an earlier image.");
            await SnapshotAsync("07-trusted-missing");

            trusted.Second.Body = sameBody;
            await WaitUntilAsync(() => DecodedImages(details).Any());
            await SnapshotAsync("08-final-trusted");

            root.Children.Remove(scroller);
            await WaitUntilAsync(() => !details.IsLoaded);
            trusted.Second.Body = remoteBody;
            root.Children.Add(scroller);
            await WaitUntilAsync(() => details.IsLoaded && DecodedImages(details).Count() >= 2);
            AssertFormatting(details);
            await SnapshotAsync("09-reloaded-property-update");
            trusted.Second.Body = sameBody;
            await WaitUntilAsync(() => DecodedImages(details).Count() == 1);
            await SnapshotAsync("10-final-restored-local");
            await WaitForCaptureAsync();
        }
        catch
        {
            await SnapshotAsync("failure-state");
            await WaitForCaptureAsync();
            throw;
        }
        finally
        {
            activeViewModel = null;
            results.ItemsSource = null;
            details.Details = null;
            _window.Content = null;
            foreach (var fixture in fixtures)
            {
                fixture.ViewModel.DetailsChanged -= OnDetailsChanged;
                fixture.ViewModel.Dispose();
                fixture.ViewModel.SafeCleanup();
            }
        }

        async Task WaitForCaptureAsync()
        {
            File.WriteAllText(Path.Combine(evidence, "ready-for-capture.txt"), Environment.ProcessId.ToString(CultureInfo.InvariantCulture));
            if (int.TryParse(Environment.GetEnvironmentVariable("CMDPAL_MARKDOWN_CAPTURE_SECONDS"), out var seconds))
            {
                var captureDeadline = Stopwatch.StartNew();
                while (captureDeadline.Elapsed < TimeSpan.FromSeconds(Math.Clamp(seconds, 0, 120)) &&
                    !File.Exists(Path.Combine(evidence, "capture-complete.txt")))
                {
                    await Task.Delay(250);
                }
            }
        }

        void OnDetailsChanged(object? sender, PageDetailsChangedEventArgs args) => details.Details = args.Details;

        void BindResults(ListViewModel viewModel)
        {
            activeViewModel = viewModel;
            results.ItemsSource = viewModel.FilteredItems;
        }

        async Task<ResultFixture> SelectProviderAsync(string providerId, string body, string title)
        {
            var first = new Details { Title = title, Body = body };
            var second = new Details { Title = "Second selected result", Body = body };
            var page = new FixturePage(first, second);
            var vm = new ListViewModel(
                page,
                TaskScheduler.FromCurrentSynchronizationContext(),
                new FixtureHost(),
                new FixtureProviderContext(providerId),
                DefaultContextMenuFactory.Instance);
            vm.DetailsChanged += OnDetailsChanged;
            var fixture = new ResultFixture(vm, first, second);
            fixtures.Add(fixture);
            BindResults(vm);
            await Task.Run(vm.InitializeProperties);
            await WaitUntilAsync(() => results.IsLoaded && vm.FilteredItems.Count == 2);
            results.SelectedIndex = 0;
            await WaitUntilAsync(() => ReferenceEquals(details.Details?.PageContext.TryGetTarget(out var context) == true ? context : null, vm) && details.Details?.Title == title);
            return fixture;
        }

        async Task AssertNoDecodedImagesAsync(string message)
        {
            await Task.Delay(500);
            details.UpdateLayout();
            Assert.AreEqual(0, All<Image>(details).Count(image => image.Source is not null), message);
        }

        async Task SnapshotAsync(string stage)
        {
            status.Text = stage;
            root.UpdateLayout();
            await Task.Delay(100);
            var snapshot = new
            {
                Stage = stage,
                ProcessId = Environment.ProcessId,
                AppAssembly = typeof(DetailsPane).Assembly.Location,
                AppModuleVersionId = typeof(DetailsPane).Module.ModuleVersionId,
                Title = details.Details?.Title,
                Body = details.Details?.Body,
                Provider = details.Details?.PageContext.TryGetTarget(out var context) == true ? context.ProviderContext.ProviderId : null,
                Renderers = All<MarkdownContentControl>(details).Select(control => new
                {
                    control.IsLoaded,
                    SourceBody = (control.Source as DetailsViewModel)?.Body ?? (control.Source as ContentMarkdownViewModel)?.Body,
                    RenderedText = (control.Content as MarkdownTextBlock)?.Text,
                }).ToArray(),
                Images = All<Image>(details).Select(image => new
                {
                    SourceType = image.Source?.GetType().FullName,
                    PixelWidth = (image.Source as BitmapSource)?.PixelWidth,
                    PixelHeight = (image.Source as BitmapSource)?.PixelHeight,
                }).ToArray(),
                Text = All<RichTextBlock>(details).Select(Text).ToArray(),
                TextBlocks = All<TextBlock>(details).Select(text => new { text.Text, FontFamily = text.FontFamily.Source }).ToArray(),
                InlineTypes = All<RichTextBlock>(details).SelectMany(Inlines).Select(inline => inline.GetType().Name).ToArray(),
            };
            File.WriteAllText(Path.Combine(evidence, stage + ".json"), JsonSerializer.Serialize(snapshot, EvidenceJsonOptions));
            var bitmap = new RenderTargetBitmap();
            await bitmap.RenderAsync(root);
            var pixels = await bitmap.GetPixelsAsync();
            using var stream = File.Open(Path.Combine(evidence, stage + ".png"), FileMode.Create).AsRandomAccessStream();
            var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream);
            encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied, (uint)bitmap.PixelWidth, (uint)bitmap.PixelHeight, 96, 96, pixels.ToArray());
            await encoder.FlushAsync();
        }
    });

    private static void AssertFormatting(DependencyObject root)
    {
        var blocks = All<RichTextBlock>(root).ToArray();
        var text = string.Join("\n", blocks.Select(Text).Concat(All<TextBlock>(root).Select(block => block.Text)));
        StringAssert.Contains(text, "Bold marker");
        StringAssert.Contains(text, "italic marker");
        StringAssert.Contains(text, "code marker");
        Assert.IsTrue(blocks.SelectMany(Inlines).Any(inline => inline is Bold || inline.FontWeight.Weight >= 600), "Bold must remain formatted, not raw Markdown.");
        Assert.IsTrue(blocks.SelectMany(Inlines).Any(inline => inline is Italic || inline.FontStyle == global::Windows.UI.Text.FontStyle.Italic), "Italic must remain formatted.");
        Assert.IsFalse(text.Contains("**Bold marker**", StringComparison.Ordinal));
    }

    private static IEnumerable<BitmapSource> DecodedImages(DependencyObject root) =>
        All<Image>(root).Select(image => image.Source).OfType<BitmapSource>().Where(source => source.PixelWidth > 0);

    private static IEnumerable<Inline> Inlines(RichTextBlock block) =>
        block.Blocks.OfType<Paragraph>().SelectMany(paragraph => Flatten(paragraph.Inlines));

    private static IEnumerable<Inline> Flatten(InlineCollection inlines)
    {
        foreach (var inline in inlines)
        {
            yield return inline;
            if (inline is Span span)
            {
                foreach (var nested in Flatten(span.Inlines))
                {
                    yield return nested;
                }
            }
        }
    }

    private static string Text(RichTextBlock block) => string.Concat(Inlines(block).OfType<Run>().Select(run => run.Text));

    private static IEnumerable<T> All<T>(DependencyObject root)
        where T : DependencyObject
    {
        if (root is T match)
        {
            yield return match;
        }

        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(root); index++)
        {
            foreach (var descendant in All<T>(VisualTreeHelper.GetChild(root, index)))
            {
                yield return descendant;
            }
        }
    }

    private static async Task GeneratePngAsync(string path)
    {
        using var stream = File.Open(path, FileMode.Create).AsRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, stream);
        var pixels = Enumerable.Range(0, 32 * 24).SelectMany(_ => new byte[] { 70, 180, 40, 255 }).ToArray();
        encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Straight, 32, 24, 96, 96, pixels);
        await encoder.FlushAsync();
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        var elapsed = Stopwatch.StartNew();
        while (!condition())
        {
            Assert.IsTrue(elapsed.Elapsed < TimeSpan.FromSeconds(12), "Native Markdown result state did not settle.");
            await Task.Delay(25);
        }
    }

    private static async Task OnUiThread(Func<Task> action)
    {
        var finished = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Assert.IsTrue(_dispatcher.TryEnqueue(async () =>
        {
            try
            {
                await action();
                finished.SetResult();
            }
            catch (Exception ex)
            {
                finished.SetException(ex);
            }
        }));
        await finished.Task.WaitAsync(TimeSpan.FromMinutes(4));
    }

    private sealed record ResultFixture(ListViewModel ViewModel, Details First, Details Second);

    private sealed record FixtureProviderContext(string ProviderId) : ICommandProviderContext
    {
        public bool SupportsPinning => false;
    }

    private sealed class FixtureContext(string providerId) : IPageContext
    {
        public TaskScheduler Scheduler { get; } = TaskScheduler.FromCurrentSynchronizationContext();

        public ICommandProviderContext ProviderContext { get; } = new FixtureProviderContext(providerId);

        public void ShowException(Exception ex, string? extensionHint = null) => throw new AssertFailedException(ex.ToString());
    }

    private sealed partial class FixtureHost : AppExtensionHost
    {
        public override string? GetExtensionDisplayName() => "Safe Markdown fixtures";
    }

    private sealed partial class FixturePage : DynamicListPage
    {
        private readonly IListItem[] _items;

        internal FixturePage(Details first, Details second)
        {
            ShowDetails = true;
            _items =
            [
                new ListItem(new NoOpCommand { Name = first.Title }) { Details = first },
                new ListItem(new NoOpCommand { Name = second.Title }) { Details = second },
            ];
        }

        public override IListItem[] GetItems() => _items;

        public override void UpdateSearchText(string oldSearch, string newSearch) => RaiseItemsChanged(_items.Length);
    }

    private sealed class LoopbackImageServer : IAsyncDisposable
    {
        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        private readonly CancellationTokenSource _stop = new();
        private readonly Task _serve;
        private int _requests;

        internal LoopbackImageServer(byte[] png)
        {
            _listener.Start();
            Url = $"http://127.0.0.1:{((IPEndPoint)_listener.LocalEndpoint).Port}/safe.png";
            _serve = ServeAsync(png);
        }

        internal string Url { get; }

        internal int RequestCount => Volatile.Read(ref _requests);

        public async ValueTask DisposeAsync()
        {
            _stop.Cancel();
            _listener.Stop();
            try
            {
                await _serve;
            }
            catch (OperationCanceledException)
            {
            }

            _stop.Dispose();
        }

        private async Task ServeAsync(byte[] png)
        {
            while (!_stop.IsCancellationRequested)
            {
                using var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                using var stream = client.GetStream();
                var buffer = new byte[4096];
                _ = await stream.ReadAsync(buffer, _stop.Token);
                Interlocked.Increment(ref _requests);
                var header = Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {png.Length}\r\nConnection: close\r\n\r\n");
                await stream.WriteAsync(header, _stop.Token);
                await stream.WriteAsync(png, _stop.Token);
            }
        }
    }
}
