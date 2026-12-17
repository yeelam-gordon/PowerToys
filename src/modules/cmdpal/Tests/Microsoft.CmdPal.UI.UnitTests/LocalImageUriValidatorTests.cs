// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using Microsoft.CmdPal.UI.Helpers.MarkdownImageProviders;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Microsoft.CmdPal.UI.UnitTests;

[TestClass]
public class LocalImageUriValidatorTests
{
    [DataTestMethod]
    [DataRow("file://example.invalid/share/image.png")]
    [DataRow("file://192.0.2.10/share/image.png")]
    [DataRow("file:////192.0.2.10/share/image.png")]
    [DataRow("file://[::1]/share/image.png")]
    [DataRow("file://[2001:db8::1]/share/image.png")]
    [DataRow("file://localhost/share/image.png")]
    [DataRow("file://localhost/C:/temp/image.png")]
    [DataRow("file://127.0.0.1/C$/temp/image.png")]
    [DataRow(@"file:///\\192.0.2.10\share\image.png")]
    [DataRow("file:///%5C%5C192.0.2.10%5Cshare%5Cimage.png")]
    [DataRow(@"file:///\\?\UNC\192.0.2.10\share\image.png")]
    [DataRow(@"file:///\\?\C:\temp\image.png")]
    [DataRow(@"file:///\\.\pipe\example")]
    [DataRow(@"file:///\\.\GLOBALROOT\Device\LanmanRedirector\192.0.2.10\share\image.png")]
    [DataRow(@"\\192.0.2.10\share\image.png")]
    [DataRow("//192.0.2.10/share/image.png")]
    [DataRow(@"\\?\UNC\192.0.2.10\share\image.png")]
    [DataRow("file:///C:relative.png")]
    [DataRow("file:///relative/image.png")]
    [DataRow("file://")]
    [DataRow("relative/image.png")]
    [DataRow("")]
    [DataRow("   ")]
    [DataRow(null)]
    [DataRow("http://example.invalid/image.png")]
    [DataRow("https://example.invalid/image.png")]
    [DataRow("data:image/png;base64,iVBORw0KGgo=")]
    [DataRow("ftp://example.invalid/image.png")]
    public void RejectsRemoteUncDeviceAndNonLocalUris(string? url)
    {
        var allowed = LocalImageUriValidator.TryGetAllowedLocalUri(url, out var uri, out var localPath);

        Assert.IsFalse(allowed, $"Expected '{url}' to be rejected.");
        Assert.IsNull(uri);
        Assert.IsNull(localPath);
    }

    [DataTestMethod]
    [DataRow("file:///C:/temp/image.png", @"C:\temp\image.png")]
    [DataRow("file:///D:/folder/my%20image.png?width=32", @"D:\folder\my image.png")]
    [DataRow("file:C:/temp/image.png", @"C:\temp\image.png")]
    [DataRow(@"C:\temp\image.png", @"C:\temp\image.png")]
    public void AllowsLocalDriveFileUris(string url, string expectedPath)
    {
        var allowed = LocalImageUriValidator.TryGetAllowedLocalUri(url, out var uri, out var localPath);

        Assert.IsTrue(allowed, $"Expected '{url}' to be allowed.");
        Assert.IsNotNull(uri);
        Assert.AreEqual(Uri.UriSchemeFile, uri.Scheme);
        Assert.AreEqual(expectedPath, localPath);
    }

    [DataTestMethod]
    [DataRow("ms-appx:///Assets/StoreLogo.png")]
    [DataRow("ms-appdata:///local/preview.png")]
    public void AllowsPackageAndAppDataUris(string url)
    {
        var allowed = LocalImageUriValidator.TryGetAllowedLocalUri(url, out var uri, out var localPath);

        Assert.IsTrue(allowed, $"Expected '{url}' to be allowed.");
        Assert.IsNotNull(uri);
        Assert.IsNull(localPath);
    }
}
