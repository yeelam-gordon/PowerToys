// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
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
                        _window = new Window { Title = "CmdPal Markdown local-image checks" };
                        _window.AppWindow.Resize(new SizeInt32(900, 640));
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
    public Task DetailsPaneBlocksRemoteFileUrisWhilePreservingLocalWebAndDataImages() => OnUiThread(async () =>
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"cmdpal-md-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        var pngPath = Path.Combine(tempDir, "fixture.png");
        var missingPath = Path.Combine(tempDir, "missing.png");
        await WriteSolidPngAsync(pngPath, 32, 24);
        var pngBytes = await File.ReadAllBytesAsync(pngPath);
        var localFileUri = new Uri(pngPath).AbsoluteUri;
        var missingFileUri = new Uri(missingPath).AbsoluteUri;
        var dataUri = "data:image/png;base64," + Convert.ToBase64String(pngBytes);

        await using var server = new LoopbackImageServer(pngBytes);

        var details = new DetailsPane();
        var context = new FixtureContext("WinGet");
        var detailsModel = new Details
        {
            Title = "Markdown details",
            Body = BuildMarkdown("Local image", localFileUri),
        };
        var viewModel = new DetailsViewModel(detailsModel, new WeakReference<IPageContext>(context));
        viewModel.InitializeProperties();

        _window.Content = new Grid
        {
            Background = new SolidColorBrush(Microsoft.UI.Colors.White),
            RequestedTheme = ElementTheme.Light,
            Children = { details },
        };

        try
        {
            await WaitUntilAsync(() => details.IsLoaded);
            details.Details = viewModel;

            // 1. Valid local drive file URI decodes normally.
            await WaitUntilAsync(() => DecodedImages(details).Count == 1);
            Assert.AreEqual(32, DecodedImages(details)[0].PixelWidth);
            AssertFormatting(details);

            // 2. Remote/UNC/device file URIs are blocked without fallback or crash.
            var blockedBody = string.Join(
                "\n\n",
                "## Remote variants",
                "**Bold marker** and *italic marker* and `code marker`.",
                "![unc1](file://192.0.2.10/share/image.png)",
                "![unc2](file:////192.0.2.10/share/image.png)",
                "![unc3](file://[::1]/share/image.png)",
                @"![unc4](file:///\\192.0.2.10\share\image.png)",
                "Tail marker");
            detailsModel.Body = blockedBody;
            await WaitUntilAsync(() => All<Image>(details).Count() >= 4 && DecodedImages(details).Count == 0);
            await Task.Delay(300);
            Assert.AreEqual(0, DecodedImages(details).Count, "Remote/UNC file URIs must not decode or fall back.");
            AssertFormatting(details);

            // 3. HTTP and data: images still decode.
            var webBody = string.Join(
                "\n\n",
                "## Web and data",
                "**Bold marker** and *italic marker* and `code marker`.",
                string.Format(CultureInfo.InvariantCulture, "![http]({0})", server.Url),
                string.Format(CultureInfo.InvariantCulture, "![data]({0})", dataUri),
                "Tail marker");
            detailsModel.Body = webBody;
            await WaitUntilAsync(() => DecodedImages(details).Count == 2);
            Assert.IsTrue(server.RequestCount > 0, "Expected loopback HTTP image request.");
            AssertFormatting(details);

            // 4. Missing local file leaves no stale image and preserves text.
            detailsModel.Body = BuildMarkdown("Missing local", missingFileUri);
            await WaitUntilAsync(() => DecodedImages(details).Count == 0);
            await Task.Delay(200);
            Assert.AreEqual(0, DecodedImages(details).Count);
            AssertFormatting(details);
        }
        finally
        {
            details.Details = null;
            _window.Content = null;
            viewModel.SafeCleanup();
            Directory.Delete(tempDir, recursive: true);
        }
    });

    private static string BuildMarkdown(string heading, string imageUrl) =>
        string.Join(
            "\n\n",
            $"## {heading}",
            "**Bold marker** and *italic marker* and `code marker`.",
            string.Format(CultureInfo.InvariantCulture, "![fixture]({0})", imageUrl),
            "Tail marker");

    private static List<BitmapImage> DecodedImages(DependencyObject root) =>
        All<Image>(root)
            .Select(i => i.Source)
            .OfType<BitmapImage>()
            .Where(b => b.PixelWidth > 0 && b.PixelHeight > 0)
            .ToList();

    private static void AssertFormatting(DependencyObject root)
    {
        var blocks = All<RichTextBlock>(root).ToList();
        var text = string.Concat(blocks.SelectMany(Inlines).OfType<Run>().Select(r => r.Text)) +
            string.Concat(All<TextBlock>(root).Select(t => t.Text));
        StringAssert.Contains(text, "Bold marker");
        StringAssert.Contains(text, "italic marker");
        StringAssert.Contains(text, "code marker");
        StringAssert.Contains(text, "Tail marker");
        Assert.IsTrue(blocks.SelectMany(Inlines).Any(i => i is Bold || i.FontWeight.Weight >= 600));
        Assert.IsTrue(blocks.SelectMany(Inlines).Any(i => i is Italic || i.FontStyle == global::Windows.UI.Text.FontStyle.Italic));
        Assert.IsFalse(text.Contains("**Bold marker**", StringComparison.Ordinal));
    }

    private static IEnumerable<Inline> Inlines(RichTextBlock block) =>
        block.Blocks.OfType<Paragraph>().SelectMany(p => Flatten(p.Inlines));

    private static IEnumerable<Inline> Flatten(InlineCollection inlines)
    {
        foreach (var inline in inlines)
        {
            yield return inline;
            if (inline is Span span)
            {
                foreach (var child in Flatten(span.Inlines))
                {
                    yield return child;
                }
            }
        }
    }

    private static IEnumerable<T> All<T>(DependencyObject root)
        where T : DependencyObject
    {
        if (root is T match)
        {
            yield return match;
        }

        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            foreach (var child in All<T>(VisualTreeHelper.GetChild(root, i)))
            {
                yield return child;
            }
        }
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        var elapsed = Stopwatch.StartNew();
        while (!condition())
        {
            Assert.IsTrue(elapsed.Elapsed < TimeSpan.FromSeconds(12), "Timed out waiting for DetailsPane state.");
            await Task.Delay(50);
        }
    }

    private static async Task WriteSolidPngAsync(string path, uint width, uint height)
    {
        var pixels = new byte[width * height * 4];
        for (var i = 0; i < pixels.Length; i += 4)
        {
            pixels[i] = 48;
            pixels[i + 1] = 180;
            pixels[i + 2] = 64;
            pixels[i + 3] = 255;
        }

        using var file = File.Create(path);
        using var ras = file.AsRandomAccessStream();
        var encoder = await BitmapEncoder.CreateAsync(BitmapEncoder.PngEncoderId, ras);
        encoder.SetPixelData(BitmapPixelFormat.Bgra8, BitmapAlphaMode.Premultiplied, width, height, 96, 96, pixels);
        await encoder.FlushAsync();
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
        await finished.Task.WaitAsync(TimeSpan.FromMinutes(2));
    }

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
