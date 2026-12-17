// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Microsoft.CmdPal.UI.UnitTests;

[TestClass]
public sealed class MarkdownImageSourcePolicyTests
{
    [TestMethod]
    [DataRow("file:///C:/Images/fixture.png")]
    [DataRow("FILE://localhost/C$/Images/fixture.png")]
    [DataRow("file://fixture.invalid/share/fixture.png")]
    [DataRow("file:////fixture.invalid/share/fixture.png")]
    [DataRow("file://127.0.0.1/share/fixture.png")]
    [DataRow("file://[::1]/share/fixture.png")]
    [DataRow("file://127.1/share/fixture.png")]
    [DataRow("file://2130706433/share/fixture.png")]
    [DataRow("file://fixture.invalid/share/../fixture.png")]
    [DataRow(@"file:\\fixture.invalid\share\fixture.png")]
    [DataRow(@"\\fixture.invalid\share\fixture.png")]
    [DataRow("//fixture.invalid/share/fixture.png")]
    [DataRow(@"C:\Images\fixture.png")]
    [DataRow("ms-appx:///Assets/fixture.png")]
    [DataRow("ms-appdata:///local/fixture.png")]
    [DataRow("relative/fixture.png")]
    [DataRow("unknown:fixture")]
    [DataRow("")]
    public void CatalogPolicyRejectsBeforeAnyProviderProbeOrLoad(string url)
    {
        // All URLs are inert strings. The fake accepts everything, so a policy
        // regression cannot be hidden by a provider rejecting an unfamiliar URI.
        var fake = new RecordingProvider();
        var provider = new CompositeImageSourceProvider(false, fake);

        Assert.IsFalse(provider.IsAllowed(url));
        Assert.IsFalse(provider.ShouldUseThisProvider(url));
        Assert.ThrowsExactly<NotSupportedException>(() => provider.GetImageSource(url));
        Assert.AreEqual(0, fake.Probes);
        Assert.AreEqual(0, fake.Loads);
    }

    [TestMethod]
    [DataRow("https://example.invalid/fixture.png")]
    [DataRow("http://example.invalid/fixture.svg")]
    [DataRow("HTTPS://example.invalid/fixture.png?--x-cmdpal-width=20")]
    [DataRow("data:image/png;base64,AA==")]
    public async Task CatalogPolicyPreservesWebAndInlineImages(string url)
    {
        var fake = new RecordingProvider();
        var provider = new CompositeImageSourceProvider(false, fake);

        Assert.IsTrue(provider.ShouldUseThisProvider(url));
        await provider.GetImageSource(url);

        Assert.AreEqual(2, fake.Probes);
        Assert.AreEqual(1, fake.Loads);
    }

    [TestMethod]
    [DataRow("file:///C:/Images/fixture.png")]
    [DataRow("ms-appx:///Assets/fixture.png")]
    [DataRow("ms-appdata:///local/fixture.png")]
    public async Task ExtensionPolicyPreservesLocalImages(string url)
    {
        var fake = new RecordingProvider();
        var provider = new CompositeImageSourceProvider(true, fake);

        Assert.IsTrue(provider.ShouldUseThisProvider(url));
        await provider.GetImageSource(url);

        Assert.AreEqual(1, fake.Loads);
    }

    [TestMethod]
    public async Task TrustedLoadDoesNotAuthorizeSameUrlForCatalog()
    {
        const string url = "file:///C:/Images/fixture.png";
        var fake = new RecordingProvider();
        var trusted = new CompositeImageSourceProvider(true, fake);
        var catalog = new CompositeImageSourceProvider(false, fake);

        await trusted.GetImageSource(url);
        var probes = fake.Probes;

        Assert.ThrowsExactly<NotSupportedException>(() => catalog.GetImageSource(url));
        Assert.AreEqual(probes, fake.Probes);
        Assert.AreEqual(1, fake.Loads);
        await trusted.GetImageSource(url);
        Assert.AreEqual(2, fake.Loads);
    }

    [TestMethod]
    [DataRow("WinGet", false)]
    [DataRow(null, false)]
    [DataRow("", false)]
    [DataRow("com.example.extension", true)]
    public void SourceIdentitySelectsImagePolicy(string? providerId, bool expected) =>
        Assert.AreEqual(expected, MarkdownSourcePolicy.AllowsLocalImages(providerId));

    private sealed class RecordingProvider : IImageSourceProvider
    {
        public int Probes { get; private set; }

        public int Loads { get; private set; }

        public bool ShouldUseThisProvider(string url)
        {
            Probes++;
            return true;
        }

        public Task<ImageSourceInfo> GetImageSource(string url)
        {
            Loads++;
            return Task.FromResult(new ImageSourceInfo(null!, ImageHints.Empty));
        }
    }
}
